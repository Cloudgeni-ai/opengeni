import { useOpenGeniText } from "@opengeni/react/messages";
import { Pressable, Text } from "react-native";
import { Icon } from "./icon";
import { fontStyle, useNativeTimelineTheme } from "./theme";

/** A picture that isn't there: no longer kept, or not read this time (`onRetry`). */
export function GoneToolPicture({ onRetry }: { onRetry?: (() => void) | undefined }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const words = t("native.timeline.previews.imageUnavailable");
  return (
    <Pressable
      disabled={!onRetry}
      {...(onRetry
        ? {
            accessibilityRole: "button" as const,
            accessibilityLabel: `${words}. ${t("native.timeline.previews.retry")}`,
            onPress: onRetry,
          }
        : {})}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 12,
        minHeight: 44,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Icon scaleWithText name="image" size={15} color={theme.colors["fg-subtle"]} />
      <Text
        style={{
          ...fontStyle(theme),
          flexShrink: 1,
          color: theme.colors["fg-muted"],
          fontSize: theme.size.sm,
        }}
      >
        {words}
      </Text>
      {onRetry ? (
        <Icon scaleWithText name="rotate-ccw" size={14} color={theme.colors["fg-muted"]} />
      ) : null}
    </Pressable>
  );
}
