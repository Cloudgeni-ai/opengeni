import { isLiquidGlassAvailable } from "expo-glass-effect";
import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, View, type ViewStyle } from "react-native";
import { withAlpha } from "./colors";

/** Whether to draw Liquid Glass: iOS 26+, the native module present, transparency allowed. */
export function useLiquidGlass(): boolean {
  const [reduceTransparency, setReduceTransparency] = useState(false);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    void AccessibilityInfo.isReduceTransparencyEnabled().then(setReduceTransparency);
    const subscription = AccessibilityInfo.addEventListener(
      "reduceTransparencyChanged",
      setReduceTransparency,
    );
    return () => subscription.remove();
  }, []);
  if (Platform.OS !== "ios" || reduceTransparency) return false;
  try {
    return isLiquidGlassAvailable();
  } catch {
    return false;
  }
}

/** How far the scroll-edge fade reaches above a floating composer. */
export const SCROLL_EDGE_PX = 24;
/** Page-color opacity of each band in the fade, top to bottom. */
const SCROLL_EDGE_STEPS = [0.1, 0.28, 0.48, 0.68, 0.84, 0.95] as const;

/**
 * The iOS scroll-edge effect: scrolling content fades into the page color
 * over {@link SCROLL_EDGE_PX} toward a bar floating over it. Controls that
 * float over the content are drawn above it, so it never dims them.
 *
 * Plain views, not an SVG gradient: a percentage-sized SVG inside an
 * absolutely positioned layer painted nothing on device.
 */
export function ScrollEdgeBand({ color, style }: { color: string; style?: ViewStyle }) {
  return (
    <View pointerEvents="none" style={[{ height: SCROLL_EDGE_PX }, style]}>
      {SCROLL_EDGE_STEPS.map((alpha) => (
        <View key={alpha} style={{ flex: 1, backgroundColor: withAlpha(color, alpha) }} />
      ))}
    </View>
  );
}
