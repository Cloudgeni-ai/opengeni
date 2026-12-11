import { useEffect, useState } from "react";

/**
 * A phone: a touch screen narrower than the layout's `sm` breakpoint, or one
 * held sideways (too short for tablets), where rows cost the most.
 */
export const PHONE_TOUCH_QUERY =
  "(pointer: coarse) and (max-width: 639.98px), (pointer: coarse) and (max-height: 499.98px)";

/**
 * Shortest conversation that fits the floating controls: the jump stack's
 * 76px plus its 12px inset, below the 64px the header covers, rounded up.
 * Shorter (a phone held sideways with the keyboard and a panel open), the
 * floating ↑ hides and the chips go back into the status row, so neither
 * covers the header or a pinned work row.
 */
export const FLOATING_CONTROLS_MIN_VIEWPORT_PX = 160;

/**
 * Whether the element given to the returned ref is shorter than `min` px,
 * tracked as it resizes. False until measured, while disabled and without
 * ResizeObserver. A height of 1px or less (before layout, or squeezed shut by
 * the very row the answer adds) keeps the last answer, so it can't flip back
 * and forth.
 */
export function useShorterThan(
  min: number,
  enabled: boolean,
): readonly [(node: HTMLElement | null) => void, boolean] {
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [short, setShort] = useState(false);
  useEffect(() => {
    if (!enabled || !node || typeof ResizeObserver !== "function") {
      setShort(false);
      return;
    }
    const measure = () => {
      const height = node.clientHeight;
      if (height <= 1) return;
      setShort(height < min);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, min, node]);
  return [setNode, short] as const;
}

/**
 * `value`, except that while `hold` is on it keeps the value it had when the
 * hold began. The chrome's own panel shortens the conversation: while one is
 * open the chips stay where they were, so opening Goal or Activity never
 * moves them.
 */
export function useHeldWhile(value: boolean, hold: boolean): boolean {
  const [kept, setKept] = useState(value);
  if (!hold && kept !== value) setKept(value);
  return hold ? kept : value;
}

/**
 * Whether the chat is on a phone, where floating controls overlay the
 * conversation instead of taking rows. False without media queries (server
 * render, tests, old hosts), so those keep the desktop layout.
 */
export function usePhoneTouchLayout(): boolean {
  const [phone, setPhone] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(PHONE_TOUCH_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(PHONE_TOUCH_QUERY);
    const update = () => setPhone(list.matches);
    update();
    list.addEventListener?.("change", update);
    return () => list.removeEventListener?.("change", update);
  }, []);
  return phone;
}
