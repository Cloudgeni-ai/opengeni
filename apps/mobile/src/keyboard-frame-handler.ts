import type { KeyboardHandler } from "react-native-keyboard-controller";

/**
 * Writes the keyboard's covered height on every frame it moves: each frame
 * of a show or hide (`onMove`), each frame of a swipe that drags it down the
 * conversation (`onInteractive`), and where it settles (`onEnd`). Nothing is
 * written when it starts moving, since that event already carries the end
 * height and the composer would jump there.
 */
export function keyboardFrameHandler(height: {
  value: number;
}): Required<Pick<KeyboardHandler, "onMove" | "onInteractive" | "onEnd">> {
  return {
    onMove: (event) => {
      "worklet";
      height.value = Math.max(0, event.height);
    },
    onInteractive: (event) => {
      "worklet";
      height.value = Math.max(0, event.height);
    },
    onEnd: (event) => {
      "worklet";
      height.value = Math.max(0, event.height);
    },
  };
}
