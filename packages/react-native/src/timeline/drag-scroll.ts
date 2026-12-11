import { useMemo, useRef } from "react";
import { PanResponder, type GestureResponderHandlers } from "react-native";

/** Movement before a vertical drag is taken from a tap target, as UIScrollView does. */
export const DRAG_SCROLL_SLOP = 8;
/** How far a release keeps travelling, in ms of its release velocity. */
export const DRAG_SCROLL_FLING_MS = 300;

/** A drag scrolls once it has moved past the slop, and more vertically than sideways. */
export function claimsScrollDrag(dx: number, dy: number): boolean {
  return Math.abs(dy) > DRAG_SCROLL_SLOP && Math.abs(dy) > Math.abs(dx);
}

/** The scroll offset a drag of `dy` from `start` reaches, kept within the content. */
export function dragScrollOffset(input: {
  start: number;
  dy: number;
  contentHeight: number;
  viewportHeight: number;
}): number {
  const end = Math.max(0, input.contentHeight - input.viewportHeight);
  return Math.min(end, Math.max(0, input.start - input.dy));
}

export type DragScrollTarget = {
  offset: () => number;
  contentHeight: () => number;
  viewportHeight: () => number;
  scrollTo: (y: number, animated: boolean) => void;
  onStart?: () => void;
  onEnd?: (y: number) => void;
};

/**
 * Touch handlers for views drawn over or beside a scroll view (a pinned header
 * copy, a navigation lane) that should scroll it when dragged, as the content
 * under them would. Taps still reach their buttons: the drag is only claimed
 * once it moves, which cancels the press it started on.
 */
export function useDragScroll(target: DragScrollTarget): GestureResponderHandlers {
  const live = useRef(target);
  live.current = target;
  const start = useRef(0);
  return useMemo(() => {
    const at = (dy: number) => {
      const t = live.current;
      return dragScrollOffset({
        start: start.current,
        dy,
        contentHeight: t.contentHeight(),
        viewportHeight: t.viewportHeight(),
      });
    };
    const release = (dy: number, vy: number) => {
      const t = live.current;
      const y = at(dy + vy * DRAG_SCROLL_FLING_MS);
      t.scrollTo(y, true);
      t.onEnd?.(y);
    };
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_event, gesture) =>
        claimsScrollDrag(gesture.dx, gesture.dy),
      onPanResponderGrant: () => {
        start.current = live.current.offset();
        live.current.onStart?.();
      },
      onPanResponderMove: (_event, gesture) => live.current.scrollTo(at(gesture.dy), false),
      onPanResponderRelease: (_event, gesture) => release(gesture.dy, gesture.vy),
      onPanResponderTerminate: (_event, gesture) => release(gesture.dy, 0),
    }).panHandlers;
  }, []);
}
