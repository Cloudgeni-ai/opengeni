import {
  type OlderHistoryLoadReceipt,
  type OlderHistoryLoader,
  invokeOlderHistoryLoaderWithReceiptCapture,
} from "../../older-history";
import { questionNavTarget } from "../../timeline/question-nav-model";

/**
 * Scroll ownership, from first principles. Everything the events hook has
 * loaded is mounted — no tip-lock window, no per-frame progressive reveal.
 * (The in-memory window is already byte/count-bounded by useSessionEvents, and
 * rows are memoized, so a full mount is cheap; the drip-feed machinery this
 * replaces was the "content is hidden, then pops in in batches" wobble.)
 *
 * Scroll invariant (tip-follow camera — see `./tip-follow.ts`):
 * - Load/remount: hidden until tip is hard-snapped across a short settle; then
 *   reveal. Live tip: DOM growth advances the pinned viewport by the same
 *   amount, so rendered content is visible immediately. Only debt that already
 *   existed before the growth goes through the camera ease.
 * - One continuous follow while hot (faster τ when behind); sleeps when cold.
 * - While pinned, tip-debt from growth/collapse must NEVER unpin, however far
 *   the tip got away — only wheel/keys/pointer-armed scroll-up, or a settled
 *   scrollend after an upward movement that neither the camera nor a shrinking
 *   range explains (Vimium / unfocused PageUp).
 *   Moving the view is the only reader signal for follow: focus and clicks
 *   inside the conversation (a card's buttons, Copy, a menu) never unpin, so
 *   answering one approval after another keeps the newest card in view. A
 *   text selection (content must not move under it) and an in-place
 *   disclosure toggle (it keeps its place) are the two non-scroll exceptions.
 *   Height shrink compensates scrollTop by Δh (collapse owns motion); tip-ease
 *   pauses briefly so the two don't fight. Programmatic camera writes are
 *   tagged so their scroll echoes never count as leave.
 * - overflow-anchor off while pinned so the browser cannot instant-correct.
 * - Scrolled up → history prepends restore via the retained group anchor
 *   (offsetTop delta); loadOlder can truncate the tip, so scrollHeight delta
 *   alone is wrong. Late layout while unpinned stays browser-owned.
 */
export const PIN_THRESHOLD_PX = 48;

/**
 * Prefetch older history when the top sentinel is this far from the viewport.
 * After a page loads we stay cool until the reader leaves this band (scrolls
 * down into content) — never re-fire from continued scroll toward y=0.
 */
export const OLDER_PREFETCH_MARGIN_PX = 400;

export const OLDER_PREFETCH_ROOT_MARGIN = `${OLDER_PREFETCH_MARGIN_PX}px 0px 0px 0px`;

// State: 0 underfill retry, 1 prefetch pending, 2 compatibility-settled,
// 3 explicit no-progress waiting to become an underfill retry.
// The tuple identity is the exact request ownership fence. The boundary may rebase
// forward while that request is pending when a bounded live-tail append evicts
// its former oldest row. First-party loaders mark the exact owner when their
// older page commits; retained direction is the fallback for other hosts.
export type OlderLoadAttempt = [
  boundary: string | undefined,
  state?: number,
  receipt?: OlderHistoryLoadReceipt,
];

export function invokeOlderLoad(
  load: OlderHistoryLoader,
  noProgress: () => void,
  attempt: OlderLoadAttempt,
  preserveTail = false,
): 1 | undefined {
  try {
    // Receipt creation is captured synchronously through legacy wrappers such
    // as `() => void loadOlder()`, even when the wrapper discards the return.
    const result = invokeOlderHistoryLoaderWithReceiptCapture(
      load,
      (receipt) => {
        attempt[2] = receipt;
      },
      preserveTail,
    ) as OlderHistoryLoadReceipt | PromiseLike<unknown> | unknown;
    const receipt =
      attempt[2] ??
      (typeof (result as { committed?: unknown } | undefined)?.committed === "boolean"
        ? (result as OlderHistoryLoadReceipt)
        : undefined);
    if (receipt) {
      attempt[2] = receipt;
      void receipt.then(
        (value) => value === false && !receipt.committed && noProgress(),
        noProgress,
      );
      return 1;
    }
    if (typeof (result as PromiseLike<unknown> | undefined)?.then != "function") {
      return;
    }
    void (result as PromiseLike<unknown>).then(
      (value) => value === false && noProgress(),
      noProgress,
    );
  } catch {
    noProgress();
  }
  return 1;
}

/**
 * Pinned = the viewport bottom is within PIN_THRESHOLD_PX of the content
 * bottom. When the scroll range itself is shorter than the threshold, the
 * whole range would count as "at the bottom" and the reader could never unpin
 * to reach older history — so the effective threshold shrinks to the range,
 * making the very top of a short window count as scrolled up. A window that
 * cannot scroll at all is always pinned.
 */
export function maxScrollOf(node: HTMLElement): number {
  // Browser layout guarantees scrollHeight is at least clientHeight.
  return node.scrollHeight - node.clientHeight;
}

/**
 * React bubbles events from portaled content (a card's setup dialog, a menu)
 * through the timeline's handlers although that content is outside the
 * scroller. Only events from the scroller's own DOM are reader intent.
 */
export function eventFromScrollerDom(event: {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}): boolean {
  return (
    event.currentTarget instanceof Node &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

/**
 * Wheel bubbled from a nested overflow scroller that can still move up — not
 * timeline intent (code blocks / notice `<pre>`).
 */
export function wheelConsumedByNestedScrollable(event: {
  deltaY: number;
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}): boolean {
  if (event.deltaY >= 0) {
    return false;
  }
  let el = event.target instanceof Element ? event.target : null;
  const root = event.currentTarget instanceof Element ? event.currentTarget : null;
  while (el && el !== root) {
    if (el instanceof HTMLElement) {
      const style = getComputedStyle(el);
      const overflowY = style.overflowY;
      if (
        (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") &&
        el.scrollHeight > el.clientHeight + 1 &&
        el.scrollTop > 0
      ) {
        return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

export function isNearBottom(node: HTMLElement): boolean {
  const maxScroll = maxScrollOf(node);
  if (maxScroll <= 1) {
    return true;
  }
  const gap = maxScroll - node.scrollTop;
  return gap < Math.min(PIN_THRESHOLD_PX, maxScroll);
}

/** Content-space top of a timeline group, or null when it is not mounted. */
export function contentTopOf(node: HTMLElement, groupKey: string): number | null {
  const element = node.querySelector(`[data-og-group-key="${cssEscapeAttribute(groupKey)}"]`);
  if (!(element instanceof HTMLElement)) {
    return null;
  }
  return element.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
}

/** The question the reader is inside of, once its start has scrolled out of view. */
/**
 * `belowHeader`: an expanded work header is pinned to the top of the scrollport,
 * so the up arrow sits just below that strip instead of covering it.
 */
export type QuestionNav = { key: string; belowHeader: boolean };

export function readQuestionNav(node: HTMLElement): QuestionNav | null {
  const view = node.getBoundingClientRect();
  const prompts = [...node.querySelectorAll<HTMLElement>("[data-og-prompt]")].flatMap((prompt) => {
    const key = prompt.dataset.ogGroupKey;
    if (!key) return [];
    const bounds = prompt.getBoundingClientRect();
    return [{ key, top: bounds.top, bottom: bounds.bottom }];
  });
  const key = questionNavTarget(prompts, { top: view.top, height: view.height });
  return key ? { key, belowHeader: workHeaderPinned(node, view) } : null;
}

/** True while an expanded outer work header is stuck to the scrollport's top edge. */
function workHeaderPinned(node: HTMLElement, view: DOMRect): boolean {
  for (const header of node.querySelectorAll<HTMLElement>(
    '[data-og-work-header="outer"][data-state="open"]',
  )) {
    const box = header.getBoundingClientRect();
    if (Math.abs(box.top - view.top) <= 1 && box.bottom > view.top) return true;
  }
  return false;
}

export function sameQuestionNav(a: QuestionNav | null, b: QuestionNav | null): boolean {
  return a === b || (!!a && !!b && a.key === b.key && a.belowHeader === b.belowHeader);
}

/** Escape a value for use inside a CSS attribute selector. */
export function cssEscapeAttribute(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function requestFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === "function") {
    return requestAnimationFrame(callback);
  }
  return window.setTimeout(() => callback(performance.now()), 16);
}

export function cancelFrame(id: number): void {
  if (typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(id);
    return;
  }
  window.clearTimeout(id);
}
