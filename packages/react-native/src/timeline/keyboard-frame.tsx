import { createContext, useContext, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

/**
 * The keyboard's live frame, from a source the host trusts to follow it on
 * every frame, including while it is dragged down by an interactive dismissal
 * (for example a shared value written from react-native-keyboard-controller's
 * `useKeyboardHandler` in `onMove`, `onInteractive` and `onEnd`). Without one,
 * the composer reads Reanimated's `useAnimatedKeyboard`, which on iOS 26 only
 * reports where the keyboard ends up.
 */
export type NativeKeyboardFrame = {
  /** How many points the keyboard covers, measured up from the window's bottom. */
  height: SharedValue<number>;
};

const KeyboardFrameContext = createContext<NativeKeyboardFrame | null>(null);

/** True inside a column that already clears the keyboard (`KeyboardLiftColumn` with a frame). */
const KeyboardLiftedContext = createContext(false);

/** Whether an ancestor column already lifts its content above the keyboard. */
export function useKeyboardLifted(): boolean {
  return useContext(KeyboardLiftedContext);
}

/**
 * Gives the session screen and composers a live keyboard frame. With it, the
 * session screen lifts its conversation and floating composer together on the
 * UI thread, so both follow the keyboard frame by frame and nothing is left
 * floating when it is swiped away. A custom `renderComposer` then receives
 * `liftWithKeyboard: false`, since its container already clears the keyboard.
 */
export function NativeKeyboardFrameProvider(props: {
  value: NativeKeyboardFrame | null;
  children: ReactNode;
}) {
  return (
    <KeyboardFrameContext.Provider value={props.value}>
      {props.children}
    </KeyboardFrameContext.Provider>
  );
}

export function useNativeKeyboardFrame(): NativeKeyboardFrame | null {
  return useContext(KeyboardFrameContext);
}

/**
 * The bottom padding that keeps a composer clear of the keyboard: the part of
 * the keyboard over the container (`keyboardBottomOffset` is the container's
 * distance from the window bottom) plus a small gap, or the resting padding
 * when the keyboard is down or entirely below the container.
 */
export function keyboardLiftPadding(input: {
  keyboardHeight: number;
  keyboardBottomOffset: number;
  restingBottom: number;
}): number {
  "worklet";
  const overlap = input.keyboardHeight - input.keyboardBottomOffset;
  return overlap > 0 ? overlap + 8 : input.restingBottom;
}

/**
 * How far a lifted column's bottom edge rises with the keyboard up: what the
 * composer's own resting padding doesn't already clear.
 */
export function keyboardLiftMargin(input: {
  keyboardHeight: number;
  keyboardBottomOffset: number;
  restingBottom: number;
}): number {
  "worklet";
  return Math.max(0, keyboardLiftPadding(input) - input.restingBottom);
}

/**
 * A column whose bottom follows the keyboard frame by frame, for content and
 * a composer that float together above it. The column's own box ends above
 * the keyboard (a bottom margin, not padding): the composer floats at its
 * bottom edge with absolute insets, which padding would not move, so padding
 * shrank the conversation while the composer stayed behind the keyboard.
 */
export function KeyboardLiftColumn({
  frame,
  restingBottom,
  keyboardBottomOffset,
  style,
  ...viewProps
}: ViewProps & {
  frame: NativeKeyboardFrame | null;
  restingBottom: number;
  keyboardBottomOffset: number;
}) {
  if (!frame) return <View {...viewProps} style={style} />;
  return (
    <LiftedColumn
      {...viewProps}
      frame={frame}
      restingBottom={restingBottom}
      keyboardBottomOffset={keyboardBottomOffset}
      style={style}
    />
  );
}

function LiftedColumn({
  frame,
  restingBottom,
  keyboardBottomOffset,
  style,
  ...viewProps
}: ViewProps & {
  frame: NativeKeyboardFrame;
  restingBottom: number;
  keyboardBottomOffset: number;
}) {
  const lift = useAnimatedStyle(() => ({
    marginBottom: keyboardLiftMargin({
      keyboardHeight: frame.height.value,
      keyboardBottomOffset,
      restingBottom,
    }),
  }));
  return (
    <KeyboardLiftedContext.Provider value={true}>
      <Animated.View {...viewProps} style={[style, lift]} />
    </KeyboardLiftedContext.Provider>
  );
}
