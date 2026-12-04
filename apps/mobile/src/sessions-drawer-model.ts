/*
 * The chats menu is a side drawer that follows the finger: a swipe right from
 * the left edge of a place drags it open, a swipe left on it (or on the dimmed
 * page beside it) drags it closed, and letting go settles it open or closed by
 * where it is and how fast it was moving. Progress runs from 0 (closed) to 1
 * (open). These run on the UI thread inside gesture callbacks, so each is a
 * worklet.
 */

/** The drawer's share of the screen width, and its widest. */
export const DRAWER_WIDTH_SHARE = 0.86;
export const DRAWER_MAX_WIDTH = 420;
/** A release faster than this (points per second) settles in its direction. */
export const DRAWER_FLICK_VELOCITY = 500;
/** How dark the page beside the open drawer gets. */
export const DRAWER_SCRIM_OPACITY = 0.4;

export function drawerPanelWidth(screenWidth: number): number {
  "worklet";
  return Math.max(1, Math.min(DRAWER_MAX_WIDTH, Math.round(screenWidth * DRAWER_WIDTH_SHARE)));
}

/** Progress while dragging: where the drag began, moved by the finger. */
export function drawerProgressFromDrag(drag: { from: number; dx: number; width: number }): number {
  "worklet";
  const next = drag.from + drag.dx / Math.max(1, drag.width);
  return Math.min(1, Math.max(0, next));
}

/**
 * Whether a released drag settles open: a flick goes its way, otherwise the
 * drawer stays open when more than half of it shows.
 */
export function drawerSettlesOpen(release: { progress: number; vx: number }): boolean {
  "worklet";
  if (release.vx >= DRAWER_FLICK_VELOCITY) return true;
  if (release.vx <= -DRAWER_FLICK_VELOCITY) return false;
  return release.progress > 0.5;
}

/** The panel's offset from its open place: fully left of the screen when closed. */
export function drawerPanelOffset(progress: number, width: number): number {
  "worklet";
  return (Math.min(1, Math.max(0, progress)) - 1) * width;
}
