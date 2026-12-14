import { fontStyle, useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { Pressable, Text } from "react-native";

/** Reads the next rows of a list in place: "Show N more", then "Loading…", or "Retry". */
export function ShowMoreRow(props: {
  /** What the rows are, for screen readers: "chats in Research". */
  what: string;
  reveal: number | undefined;
  loading: boolean;
  failed: boolean;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const more = props.reveal === undefined ? "more" : `${props.reveal} more`;
  const label = props.loading ? "Loading…" : props.failed ? "Retry" : `Show ${more}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        props.loading
          ? `Loading ${props.what}`
          : props.failed
            ? `Retry ${props.what}`
            : `Show ${more} ${props.what}`
      }
      accessibilityState={{ busy: props.loading, disabled: props.loading }}
      disabled={props.loading}
      onPress={props.onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        alignItems: "center",
        justifyContent: "center",
        borderRadius: theme.radius.md,
        backgroundColor: pressed ? c.hover : "transparent",
      })}
    >
      <Text style={{ ...fontStyle(theme), fontSize: 13, color: c["fg-muted"] }}>{label}</Text>
    </Pressable>
  );
}
