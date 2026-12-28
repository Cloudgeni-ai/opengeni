import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { MOTION_INSPECT_SCALE } from "../lib/motion-inspect";
import { prefersReducedMotion } from "../lib/motion";

/** A row or two: the same time as `--og-duration-disclose`. */
const BASE_MS = 120;
const BASE_HEIGHT_PX = 100;
const MS_PER_EXTRA_PX = 0.4;
const MAX_MS = 360;

/** How long a fold takes to travel `height` pixels: taller moves take longer. */
export function foldDuration(height: number): number {
  const ms = BASE_MS + Math.max(0, height - BASE_HEIGHT_PX) * MS_PER_EXTRA_PX;
  return Math.round(Math.min(ms, MAX_MS)) * MOTION_INSPECT_SCALE;
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * Motion for a finished turn's fold, on top of the CSS expand/collapse pair.
 *
 * The fold travels only as far as the reader can see (to the bottom of the
 * window), in a time that fits that distance, so tall steps don't cross the
 * screen in a frame or two and a very long turn costs no more than a short one.
 * Rows that arrive after the fold opened (steps still being read, a row whose
 * code loads on first use) grow it in one glide instead of a jump. Heights are
 * read once per change, never per frame.
 *
 * Returns the style for the collapsible content, or undefined for the CSS
 * defaults. `panelRef` is that content; its only child is the measured body.
 */
export function useFoldMotion(
  panelRef: RefObject<HTMLElement | null>,
  open: boolean,
  enabled: boolean,
): CSSProperties | undefined {
  const [travel, setTravel] = useState<{ height: number; duration: number } | null>(null);
  const lastOpen = useRef(open);
  useIsomorphicLayoutEffect(() => {
    if (lastOpen.current === open) return;
    lastOpen.current = open;
    const panel = panelRef.current;
    const height = enabled && panel ? visibleHeight(panel, bodyHeight(panel)) : 0;
    setTravel(height > 0 ? { height, duration: foldDuration(height) } : null);
  }, [open, enabled, panelRef]);

  useIsomorphicLayoutEffect(() => {
    const panel = panelRef.current;
    const body = panel?.firstElementChild;
    if (!open || !enabled || !panel || !body || typeof ResizeObserver === "undefined") return;
    let height = bodyHeight(panel);
    let width = panel.clientWidth;
    let glide: Animation | undefined;
    // Once the reader works inside the fold, its rows move by their own rules.
    let handedOver = false;
    const handOver = () => {
      handedOver = true;
    };
    const observer = new ResizeObserver(() => {
      const next = bodyHeight(panel);
      const before = height;
      const resized = panel.clientWidth !== width;
      height = next;
      width = panel.clientWidth;
      if (handedOver || resized || Math.abs(next - before) < 1 || prefersReducedMotion()) return;
      if (typeof panel.animate !== "function") return;
      // Mid-motion the panel is not at its body's height: go on from there.
      const moving = panel.getAnimations().some((animation) => animation.playState === "running");
      const from = visibleHeight(panel, moving ? panel.getBoundingClientRect().height : before);
      const to = visibleHeight(panel, next);
      glide?.cancel();
      glide = undefined;
      if (Math.abs(to - from) < 1) return;
      glide = panel.animate([{ height: `${from}px` }, { height: `${to}px` }], {
        duration: foldDuration(Math.abs(to - from)),
        easing:
          getComputedStyle(panel).getPropertyValue("--og-ease-in-out").trim() || "ease-in-out",
      });
    });
    observer.observe(body);
    panel.addEventListener("pointerdown", handOver, true);
    panel.addEventListener("keydown", handOver, true);
    return () => {
      observer.disconnect();
      panel.removeEventListener("pointerdown", handOver, true);
      panel.removeEventListener("keydown", handOver, true);
      glide?.cancel();
    };
  }, [open, enabled, panelRef]);

  if (!enabled || !travel) return undefined;
  return {
    // Radix's measured height, which the keyframes travel to and from.
    ["--radix-collapsible-content-height" as string]: `${travel.height}px`,
    animationDuration: `${travel.duration}ms`,
  };
}

function bodyHeight(panel: HTMLElement): number {
  return panel.firstElementChild?.getBoundingClientRect().height ?? 0;
}

/** The part of `height` above the bottom of the window; all of it when the panel is out of view. */
function visibleHeight(panel: HTMLElement, height: number): number {
  const room = window.innerHeight - panel.getBoundingClientRect().top;
  return room > 0 ? Math.min(height, room) : height;
}
