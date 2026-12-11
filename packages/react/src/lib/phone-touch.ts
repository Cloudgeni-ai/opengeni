import { useEffect, useState } from "react";

/**
 * A phone: a touch screen narrower than the layout's `sm` breakpoint, or one
 * held sideways (too short for tablets), where rows cost the most.
 */
export const PHONE_TOUCH_QUERY =
  "(pointer: coarse) and (max-width: 639.98px), (pointer: coarse) and (max-height: 499.98px)";

/**
 * Shortest conversation that fits the floating controls: the jump stack's
 * 76px plus its 12px inset, below the 64px the header and a pinned work row
 * cover, rounded up. Shorter (a phone held sideways with the keyboard or a
 * chip's panel open), the floating ↑ hides and the chips go back into the
 * status row, so neither covers the header or a pinned work row.
 */
export const FLOATING_CONTROLS_MIN_VIEWPORT_PX = 160;

/**
 * Whether the conversation is shorter than `min` px, tracked as it resizes.
 * Moving the chips into the status row only shortens it, and floating them
 * again only lengthens it, so the answer can't flip back and forth. False
 * until measured, while disabled and without ResizeObserver. A conversation
 * of 1px or less is short once the status row is laid out (squeezed shut);
 * with neither laid out (before layout, or a hidden pane) the last answer
 * stands.
 */
export function useShortOfRoom(
  min: number,
  enabled: boolean,
): readonly [
  conversationRef: (node: HTMLElement | null) => void,
  statusRowRef: (node: HTMLElement | null) => void,
  short: boolean,
] {
  const [conversation, setConversation] = useState<HTMLElement | null>(null);
  const [statusRow, setStatusRow] = useState<HTMLElement | null>(null);
  const [short, setShort] = useState(false);
  useEffect(() => {
    if (!enabled || !conversation || typeof ResizeObserver !== "function") {
      setShort(false);
      return;
    }
    const measure = () => {
      const height = conversation.clientHeight;
      if (height <= 1 && (statusRow?.offsetHeight ?? 0) <= 1) return;
      setShort(height < min);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(conversation);
    if (statusRow) observer.observe(statusRow);
    return () => observer.disconnect();
  }, [conversation, enabled, min, statusRow]);
  return [setConversation, setStatusRow, short] as const;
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
