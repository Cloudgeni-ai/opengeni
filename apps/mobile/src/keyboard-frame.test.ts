import { expect, mock, test } from "bun:test";

/*
 * Bendik (30 Nov 2026): swiping the keyboard away left the composer floating
 * where the keyboard had been. The frame the composer follows is written on
 * every frame the keyboard moves, a swipe included, and not at the start of a
 * move (that event already carries where the keyboard ends up).
 */
mock.module("react-native", () => ({ Platform: { OS: "ios" } }));
mock.module("react-native-keyboard-controller", () => ({
  KeyboardProvider: () => null,
  useKeyboardHandler: () => {},
}));
mock.module("react-native-reanimated", () => ({ useSharedValue: (value: number) => ({ value }) }));
mock.module("@opengeni/react-native/timeline", () => ({ NativeKeyboardFrameProvider: () => null }));
const { keyboardFrameHandler } = await import("./keyboard-frame");

const event = (height: number) => ({ height, progress: height / 300, duration: 250, target: 1 });

test("the frame follows each step of a show, a swipe down and where it settles", () => {
  const height = { value: 0 };
  const handler = keyboardFrameHandler(height) as Record<
    string,
    (e: ReturnType<typeof event>) => void
  >;
  // No onStart: it would jump the composer to the end height at once.
  expect(handler.onStart).toBeUndefined();
  for (const step of [40, 160, 300]) {
    handler.onMove!(event(step));
    expect(height.value).toBe(step);
  }
  // The reader drags the keyboard down the conversation.
  for (const step of [260, 180, 90]) {
    handler.onInteractive!(event(step));
    expect(height.value).toBe(step);
  }
  handler.onEnd!(event(0));
  expect(height.value).toBe(0);
});
