import { useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { useEffect } from "react";
import { useWindowDimensions, View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";

const TITLE_WIDTHS = ["62%", "78%", "54%", "70%"] as const;

/**
 * Chat rows still being read, at a plain row's height so the list keeps its
 * place when they land. Screen readers hear one line for all of them.
 */
export function SessionRowPlaceholders(props: { count: number; label: string }) {
  const theme = useNativeTimelineTheme();
  const fill = theme.colors["surface-3"];
  // A plain row's padding, then its two lines, which grow with the system text size.
  const height = 18 + 36 * useWindowDimensions().fontScale;
  const reduceMotion = useReducedMotion();
  const opacity = useSharedValue(1);
  useEffect(() => {
    if (reduceMotion) return;
    opacity.value = withRepeat(withTiming(0.5, { duration: 700 }), -1, true);
    return () => cancelAnimation(opacity);
  }, [opacity, reduceMotion]);
  const pulse = useAnimatedStyle(() => ({ opacity: opacity.value }));
  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={props.label}
      style={pulse}
    >
      {Array.from({ length: props.count }, (_, index) => (
        <View
          key={index}
          style={{
            height,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingHorizontal: 8,
          }}
        >
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: fill }} />
          <View style={{ flex: 1, gap: 8 }}>
            <View
              style={{
                width: TITLE_WIDTHS[index % TITLE_WIDTHS.length],
                height: 12,
                borderRadius: theme.radius.sm,
                backgroundColor: fill,
              }}
            />
            <View
              style={{
                width: "28%",
                height: 8,
                borderRadius: theme.radius.sm,
                backgroundColor: fill,
              }}
            />
          </View>
        </View>
      ))}
    </Animated.View>
  );
}
