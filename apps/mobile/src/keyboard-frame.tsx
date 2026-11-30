import {
  NativeKeyboardFrameProvider,
  type NativeKeyboardFrame,
} from "@opengeni/react-native/timeline";
import { useMemo, type ReactNode } from "react";
import { Platform } from "react-native";
import { KeyboardProvider, useKeyboardHandler } from "react-native-keyboard-controller";
import { useSharedValue } from "react-native-reanimated";
import { keyboardFrameHandler } from "@/keyboard-frame-handler";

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
