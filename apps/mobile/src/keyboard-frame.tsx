import {
  NativeKeyboardFrameProvider,
  type NativeKeyboardFrame,
} from "@opengeni/react-native/timeline";
import { useMemo, type ReactNode } from "react";
import { Platform } from "react-native";
import {
  KeyboardProvider,
  useKeyboardHandler,
  type KeyboardHandler,
} from "react-native-keyboard-controller";
import { useSharedValue } from "react-native-reanimated";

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

/**
 * The keyboard's live frame for the chat and new-chat composers. On iOS,
 * keyboard-controller reports the keyboard on every frame, including while a
 * swipe down the conversation drags it away (keyboardDismissMode
 * "interactive"); Reanimated's own keyboard observer only reports where the
 * keyboard ends up on iOS 26, which left the composer floating mid-screen.
 * Android keeps its window-measured lift, so the controller stays off there.
 */
export function AppKeyboardProvider({ children }: { children: ReactNode }) {
  const ios = Platform.OS === "ios";
  return (
    <KeyboardProvider enabled={ios}>
      {ios ? <LiveKeyboardFrame>{children}</LiveKeyboardFrame> : children}
    </KeyboardProvider>
  );
}

function LiveKeyboardFrame({ children }: { children: ReactNode }) {
  const height = useSharedValue(0);
  useKeyboardHandler(keyboardFrameHandler(height), []);
  const frame = useMemo<NativeKeyboardFrame>(() => ({ height }), [height]);
  return <NativeKeyboardFrameProvider value={frame}>{children}</NativeKeyboardFrameProvider>;
}
