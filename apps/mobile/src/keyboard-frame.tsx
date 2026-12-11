import {
  NativeKeyboardFrameProvider,
  type NativeKeyboardFrame,
} from "@opengeni/react-native/timeline";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Keyboard, Platform } from "react-native";
import { KeyboardProvider, useKeyboardHandler } from "react-native-keyboard-controller";
import { useSharedValue } from "react-native-reanimated";
import { keyboardFrameHandler } from "@/keyboard-frame-handler";

/**
 * Whether a keyboard at least `minHeight` tall is up. iOS hears it as it
 * starts to rise (Will), Android once it is shown (Did, the only events it
 * sends). A shorter one, such as a hardware keyboard's suggestion strip,
 * counts as down.
 */
export function useKeyboardShown(minHeight = 0): boolean {
  const [shown, setShown] = useState(
    () => Keyboard.isVisible() && (Keyboard.metrics()?.height ?? 0) >= minHeight,
  );
  useEffect(() => {
    const ios = Platform.OS === "ios";
    setShown(Keyboard.isVisible() && (Keyboard.metrics()?.height ?? 0) >= minHeight);
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", (event) =>
      setShown(event.endCoordinates.height >= minHeight),
    );
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () =>
      setShown(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, [minHeight]);
  return shown;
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
