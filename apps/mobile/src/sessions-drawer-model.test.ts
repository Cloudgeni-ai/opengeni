import { describe, expect, test } from "bun:test";
import {
  DRAWER_MAX_WIDTH,
  drawerPanelOffset,
  drawerPanelWidth,
  drawerProgressFromDrag,
  drawerSettlesOpen,
} from "./sessions-drawer-model";

/*
 * Bendik (30 Nov 2026): the chats menu opened by the top-left button could
 * only be left with a tap. It is now a drawer that follows the finger open
 * from the left edge and closed with a swipe left, and settles on release.
 */
describe("sessions drawer", () => {
  test("the panel takes most of a phone and stops at a tablet-friendly width", () => {
    expect(drawerPanelWidth(393)).toBe(338);
    expect(drawerPanelWidth(1024)).toBe(DRAWER_MAX_WIDTH);
  });

  test("the panel follows the finger in both directions and stays on screen", () => {
    const width = 300;
    // Opening from the edge: 150 points right shows half of it.
    expect(drawerProgressFromDrag({ from: 0, dx: 150, width })).toBe(0.5);
    // Closing: a swipe left moves it back by the same amount.
    expect(drawerProgressFromDrag({ from: 1, dx: -75, width })).toBe(0.75);
    expect(drawerProgressFromDrag({ from: 1, dx: 80, width })).toBe(1);
    expect(drawerProgressFromDrag({ from: 0, dx: -40, width })).toBe(0);
    expect(drawerPanelOffset(0.75, width)).toBe(-75);
    expect(drawerPanelOffset(0, width)).toBe(-300);
  });

  test("release settles by position, and a flick goes its way", () => {
    expect(drawerSettlesOpen({ progress: 0.6, vx: 0 })).toBe(true);
    expect(drawerSettlesOpen({ progress: 0.4, vx: 0 })).toBe(false);
    // A quick flick left closes even when most of it still shows.
    expect(drawerSettlesOpen({ progress: 0.9, vx: -800 })).toBe(false);
    // A quick flick right from the edge opens it after a short drag.
    expect(drawerSettlesOpen({ progress: 0.15, vx: 800 })).toBe(true);
  });
});
