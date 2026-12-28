import Animated from "react-native-reanimated";
import { Pressable } from "react-native";
import { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import { Icon } from "../icon";
import { withAlpha } from "../primitives";
import { useNativeTimelineTheme } from "../theme";
import { MIN_TOUCH_TARGET } from "../touch-target";
import { NAV_BUTTON_PX } from "./types";

/**
 * The web timeline's navigation button (NAV_BUTTON_CLASS): 32pt round, surface-3
 * at 90% with a border and shadow, a 16pt fg-muted arrow, and a 44pt touch target.
 */
export function NavButton(props: {
  icon: "arrow-up" | "arrow-down";
  label: string;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  return (
    <Animated.View
      entering={FadeIn.duration(150)}
      exiting={FadeOut.duration(150)}
      // The other button leaving slides this one into its place.
      layout={LinearTransition.duration(150)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.label}
        onPress={props.onPress}
        hitSlop={(MIN_TOUCH_TARGET - NAV_BUTTON_PX) / 2}
        style={({ pressed }) => ({
          width: NAV_BUTTON_PX,
          height: NAV_BUTTON_PX,
          borderRadius: NAV_BUTTON_PX / 2,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1,
          borderColor: pressed ? c["border-strong"] : c.border,
          backgroundColor: withAlpha(c["surface-3"], 0.9),
          shadowColor: "#000",
          shadowOpacity: 0.1,
          shadowRadius: 6,
          shadowOffset: { width: 0, height: 2 },
          elevation: 3,
        })}
      >
        {({ pressed }) => (
          <Icon name={props.icon} size={16} color={pressed ? c.fg : c["fg-muted"]} />
        )}
      </Pressable>
    </Animated.View>
  );
}
