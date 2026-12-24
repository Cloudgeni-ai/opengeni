import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentRef,
  type RefObject,
} from "react";
import {
  Keyboard,
  Platform,
  StatusBar,
  TurboModuleRegistry,
  useWindowDimensions,
  View,
  type ViewProps,
} from "react-native";

function subscribeToKeyboardMetrics(onChange: () => void) {
  const shown = Keyboard.addListener("keyboardDidShow", onChange);
  const hidden = Keyboard.addListener("keyboardDidHide", onChange);
  return () => {
    shown.remove();
    hidden.remove();
  };
}

const getKeyboardMetrics = () => Keyboard.metrics();

export function useKeyboardMetrics() {
  // Read the same snapshot before and after subscribing so a keyboard hide
  // between rendering and subscription cannot leave the composer lifted.
  return useSyncExternalStore(subscribeToKeyboardMetrics, getKeyboardMetrics);
}

function androidKeyboardCoordinateOffset(): number {
  // Keyboard.screenY is screen-relative. On RN 0.86+ measureInWindow uses
  // the same origin in edge-to-edge activities; earlier RN versions and
  // non-edge-to-edge activities subtract the top system inset.
  const version = Platform.constants.reactNativeVersion;
  const deviceInfo = TurboModuleRegistry.get("DeviceInfo");
  const constants = deviceInfo?.getConstants?.() as { readonly isEdgeToEdge?: boolean } | undefined;
  if ((version.major > 0 || version.minor >= 86) && constants?.isEdgeToEdge) {
    return 0;
  }
  return StatusBar.currentHeight ?? 0;
}

/**
 * How much of a view the Android keyboard covers. Pad the view by it and keep
 * its box where it is: the box is what is measured. Call `measure` from the
 * view's `onLayout`.
 */
export function useAndroidKeyboardOverlap(input: {
  enabled: boolean;
  keyboardTop: number | undefined;
  windowHeight: number;
  keyboardBottomOffset: number;
}): {
  ref: RefObject<ComponentRef<typeof View> | null>;
  measure: () => void;
  overlap: number;
} {
  const { enabled, keyboardTop, windowHeight, keyboardBottomOffset } = input;
  // The activity's Reanimated observer can keep an OPEN height after its last
  // subscriber unmounts. React Native's Keyboard keeps observing the root view.
  const visible = enabled && keyboardTop !== undefined;
  const ref = useRef<ComponentRef<typeof View>>(null);
  const [measuredBottom, setMeasuredBottom] = useState<number>();
  const measure = useCallback(() => {
    if (!enabled) return;
    ref.current?.measureInWindow((_x, y, width, height) => {
      if (width > 0 && height > 0) setMeasuredBottom(y + height);
    });
  }, [enabled]);
  useLayoutEffect(() => {
    if (visible) measure();
  }, [measure, visible, keyboardTop, windowHeight]);
  // If the host has already resized its container above the keyboard, there
  // is no overlap to pad. A host can also reserve space below the view.
  const expectedBottom = windowHeight - keyboardBottomOffset;
  const bottom = Math.min(expectedBottom, measuredBottom ?? expectedBottom);
  const overlap = visible
    ? Math.max(0, bottom - (keyboardTop - androidKeyboardCoordinateOffset()))
    : 0;
  return { ref, measure, overlap };
}

/** A column that ends above the Android keyboard while it is up. */
export function AndroidKeyboardColumn({
  keyboardBottomOffset,
  restingBottom,
  style,
  ...viewProps
}: Omit<ViewProps, "onLayout"> & { keyboardBottomOffset: number; restingBottom: number }) {
  const { height: windowHeight } = useWindowDimensions();
  const keyboard = useKeyboardMetrics();
  const { ref, measure, overlap } = useAndroidKeyboardOverlap({
    enabled: true,
    keyboardTop: keyboard?.screenY,
    windowHeight,
    keyboardBottomOffset,
  });
  return (
    <View
      {...viewProps}
      ref={ref}
      onLayout={measure}
      style={[style, { paddingBottom: overlap > 0 ? overlap + 8 : restingBottom }]}
    />
  );
}
