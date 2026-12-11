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
 * Shorter (a phone held sideways with the keyboard open), the floating ↑
 * hides, and the chips go back into the status row when the conversation and
 * that row together are shorter, so neither covers the header or a pinned
 * work row.
 */
export const FLOATING_CONTROLS_MIN_VIEWPORT_PX = 160;

/**
 * Shortest conversation the floating chips fit over: their 34px pill and its
 * 12px margin, rounded up. Shorter (a chip's panel open on a phone held
 * sideways), they'd rise out of the conversation and be clipped.
 */
export const FLOATING_CHIPS_MIN_CONVERSATION_PX = 60;

/** The room the floating chips need (see `useShortOfRoom`). */
export const FLOATING_CHIPS_ROOM = {
  total: FLOATING_CONTROLS_MIN_VIEWPORT_PX,
  conversation: FLOATING_CHIPS_MIN_CONVERSATION_PX,
} as const;

/**
 * Whether there's too little room for the floating chips, tracked as the
 * conversation and the status row below it resize: their sum is under
 * `room.total` px, or the conversation alone is under `room.conversation` px.
 * The sum doesn't change when a chip's panel opens or closes, or when the
 * chips move into the row, and moving them into the row only shortens the
 * conversation, so the answer can't flip back and forth. False until
 * measured, while disabled and without ResizeObserver. A conversation of 1px
 * or less is short once the row is laid out; with neither laid out (before
 * layout, or a hidden pane) the last answer stands.
 */
export function useShortOfRoom(
  room: { total: number; conversation: number },
  enabled: boolean,
): readonly [
  conversationRef: (node: HTMLElement | null) => void,
  statusRowRef: (node: HTMLElement | null) => void,
  short: boolean,
] {
  const [conversation, setConversation] = useState<HTMLElement | null>(null);
  const [statusRow, setStatusRow] = useState<HTMLElement | null>(null);
  const [short, setShort] = useState(false);
  const { total, conversation: minConversation } = room;
  useEffect(() => {
    if (!enabled || !conversation || typeof ResizeObserver !== "function") {
      setShort(false);
      return;
    }
    const measure = () => {
      const height = conversation.clientHeight;
      const row = statusRow?.offsetHeight ?? 0;
      if (height <= 1 && row <= 1) return;
      setShort(height < minConversation || height + row < total);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(conversation);
    if (statusRow) observer.observe(statusRow);
    return () => observer.disconnect();
  }, [conversation, enabled, minConversation, statusRow, total]);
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
