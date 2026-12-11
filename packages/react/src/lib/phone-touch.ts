import { useEffect, useState } from "react";

/** A phone: a touch screen narrower than the layout's `sm` breakpoint. */
export const PHONE_TOUCH_QUERY = "(max-width: 639.98px) and (pointer: coarse)";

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
