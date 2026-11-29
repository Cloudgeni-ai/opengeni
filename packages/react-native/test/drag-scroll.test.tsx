import { expect, mock, test } from "bun:test";
import { registerDom, renderHook } from "../../react/test/render-hook";

registerDom();

type Config = Record<string, (event: unknown, gesture: Record<string, number>) => unknown>;

mock.module("react-native", () => ({
  // The handlers are the config itself, so the test can drive the gesture.
  PanResponder: { create: (config: Config) => ({ panHandlers: config }) },
}));

const { claimsScrollDrag, dragScrollOffset, useDragScroll, DRAG_SCROLL_FLING_MS } =
  await import("../src/timeline/drag-scroll");

test("a drag is taken for scrolling only past the slop and mostly vertical", () => {
  expect(claimsScrollDrag(0, 4)).toBe(false);
  expect(claimsScrollDrag(0, -12)).toBe(true);
  expect(claimsScrollDrag(20, 12)).toBe(false);
  expect(claimsScrollDrag(3, 30)).toBe(true);
});

test("a drag moves the offset against the finger and stays within the content", () => {
  const base = { contentHeight: 2000, viewportHeight: 500 };
  expect(dragScrollOffset({ ...base, start: 600, dy: 100 })).toBe(500);
  expect(dragScrollOffset({ ...base, start: 600, dy: -100 })).toBe(700);
  expect(dragScrollOffset({ ...base, start: 50, dy: 400 })).toBe(0);
  expect(dragScrollOffset({ ...base, start: 1400, dy: -400 })).toBe(1500);
  // Content shorter than the viewport can't scroll.
  expect(dragScrollOffset({ contentHeight: 300, viewportHeight: 500, start: 0, dy: -80 })).toBe(0);
});

test("dragging the handlers scrolls the target and hands follow back at the end", async () => {
  const calls: Array<[number, boolean]> = [];
  const events: string[] = [];
  let offset = 800;
  const hook = await renderHook(
    () =>
      useDragScroll({
        offset: () => offset,
        contentHeight: () => 3000,
        viewportHeight: () => 600,
        scrollTo: (y, animated) => {
          offset = y;
          calls.push([y, animated]);
        },
        onStart: () => events.push("start"),
        onEnd: (y) => events.push(`end ${y}`),
      }),
    undefined,
  );
  const handlers = hook.result.current as unknown as Config;
  expect(handlers.onMoveShouldSetPanResponderCapture!({}, { dx: 1, dy: 2 })).toBe(false);
  expect(handlers.onMoveShouldSetPanResponderCapture!({}, { dx: 1, dy: 20 })).toBe(true);
  handlers.onPanResponderGrant!({}, {});
  handlers.onPanResponderMove!({}, { dy: 120 });
  handlers.onPanResponderMove!({}, { dy: 200 });
  handlers.onPanResponderRelease!({}, { dy: 200, vy: 0.5 });
  expect(calls).toEqual([
    [680, false],
    [600, false],
    [800 - 200 - 0.5 * DRAG_SCROLL_FLING_MS, true],
  ]);
  expect(events).toEqual(["start", `end ${800 - 200 - 0.5 * DRAG_SCROLL_FLING_MS}`]);
  await hook.unmount();
});
