import {
  NativeKeyboardFrameProvider,
  type NativeKeyboardFrame,
} from "@opengeni/react-native/timeline";
import { useMemo, type ReactNode } from "react";
import { Platform } from "react-native";
import { KeyboardProvider, useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { useDerivedValue } from "react-native-reanimated";

/** Points the keyboard covers, from keyboard-controller's height (negative while it is up). */
export function keyboardCoverFromControllerHeight(height: number): number {
  "worklet";
  return Math.max(0, -height);
}

/**
 * The keyboard's live frame for the chat and new-chat composers. On iOS,
 * keyboard-controller follows the keyboard on every frame, including while a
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
  const { height } = useReanimatedKeyboardAnimation();
  const covered = useDerivedValue(() => keyboardCoverFromControllerHeight(height.value));
  const frame = useMemo<NativeKeyboardFrame>(() => ({ height: covered }), [covered]);
  return <NativeKeyboardFrameProvider value={frame}>{children}</NativeKeyboardFrameProvider>;
}
