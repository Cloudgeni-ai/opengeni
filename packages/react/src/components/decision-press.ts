import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { dequal } from "dequal";

/*
 * Where the press behind a decision's click began.
 *
 * A browser sends a tap's click to whatever is under the finger when it lifts,
 * not to what it was put down on. When a card changes under the finger, that
 * click can land on a button the person never pressed. So a decision counts
 * only if its press began on that button, for that request, while it was
 * usable. A click with no pointer press behind it (keyboard, assistive
 * technology, `click()`) always counts.
 */
type Press = {
  pointerId: number;
  lifted: boolean;
  /** What the pressed button would have decided; unset when it was no usable button. */
  target?: { decides: unknown } | undefined;
};
type Tracker = { users: number; press: Press | null; stop: () => void };

const trackers = new WeakMap<Document, Tracker>();
/** What each decision button on the page decides, as last rendered. */
const buttons = new WeakMap<EventTarget, unknown>();

function track(document: Document): () => void {
  let tracker = trackers.get(document);
  if (!tracker) {
    const created: Tracker = { users: 0, press: null, stop: () => {} };
    const down = (event: PointerEvent) => {
      const button = event.composedPath().find((node) => buttons.has(node)) as Element | undefined;
      created.press = {
        pointerId: event.pointerId,
        lifted: false,
        target:
          button && !button.matches(":disabled") ? { decides: buttons.get(button) } : undefined,
      };
    };
    const up = (event: PointerEvent) => {
      // Lifted without having been seen going down: the press began before
      // this card was there, or on a disabled button (Firefox reports none).
      if (!created.press || created.press.lifted)
        created.press = { pointerId: event.pointerId, lifted: true };
      else if (created.press.pointerId === event.pointerId) created.press.lifted = true;
    };
    // The browser took the press over, to scroll: no click follows it.
    const cancel = () => {
      created.press = null;
    };
    const view = document.defaultView ?? window;
    view.addEventListener("pointerdown", down, true);
    view.addEventListener("pointerup", up, true);
    view.addEventListener("pointercancel", cancel, true);
    created.stop = () => {
      view.removeEventListener("pointerdown", down, true);
      view.removeEventListener("pointerup", up, true);
      view.removeEventListener("pointercancel", cancel, true);
    };
    trackers.set(document, created);
    tracker = created;
  }
  const used = tracker;
  used.users += 1;
  return () => {
    used.users -= 1;
    if (used.users > 0) return;
    used.stop();
    trackers.delete(document);
  };
}

/**
 * Follows presses while mounted. The surface that swaps cards uses it, so a
 * press stays known while one card's buttons replace another's.
 */
export function useTrackPresses(): void {
  useLayoutEffect(() => track(document), []);
}

function pressCounts(event: MouseEvent, decides: unknown, document: Document): boolean {
  // No pointer behind it: Enter, Space and `click()` report no click count,
  // and a browser's own simulated click reports pointer -1.
  if (event.detail === 0 || (event as Partial<PointerEvent>).pointerId === -1) return true;
  const tracker = trackers.get(document);
  const press = tracker?.press;
  if (!tracker || !press) return true;
  tracker.press = null;
  return press.target !== undefined && dequal(press.target.decides, decides);
}

/** The waiting request the buttons inside decide. */
const DecisionRequestContext = createContext<unknown>(undefined);
export const DecisionRequestProvider = DecisionRequestContext.Provider;
/** The request around a button, or `fallback` for a card shown on its own. */
export function useDecisionRequest(fallback?: unknown): unknown {
  return useContext(DecisionRequestContext) ?? fallback;
}

/**
 * Props for a button that decides something. `decides` says what, compared by
 * value: the same button drawn anew for the same decision is still the same.
 */
export function useDecisionPress(
  decides: unknown,
  onDecide?: (() => void) | undefined,
): {
  ref: RefObject<HTMLButtonElement | null>;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
} {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    return track(ref.current?.ownerDocument ?? document);
  }, []);
  useLayoutEffect(() => {
    if (ref.current) buttons.set(ref.current, decides);
  });
  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (pressCounts(event.nativeEvent, decides, event.currentTarget.ownerDocument)) onDecide?.();
      // Also keeps a form's submit button from sending the form.
      else event.preventDefault();
    },
    [decides, onDecide],
  );
  return { ref, onClick };
}
