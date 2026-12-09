import { formatClockTime } from "@opengeni/react/timeline-model";
import { useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon } from "./icon";
import { useNativeTimelineMessages } from "./messages";
import { fontStyle, useNativeTimelineTheme } from "./theme";

/**
 * The web footer stamp. Hermes/iOS ICU joins date and time with " at " where the
 * browser's ICU uses ", "; normalize to the web form.
 */
export function nativeClockTime(t: OpenGeniText, iso: string): string {
  return formatClockTime(t, iso).replace(" at ", ", ");
}

/** A message's copy button, host actions and time, under its bubble. */
export function MessageFooter({
  text,
  occurredAt,
  align,
  actions,
  onCopy,
}: {
  text: string;
  occurredAt: string;
  align: "start" | "end";
  actions?: ReactNode;
  onCopy?: ((text: string) => void) | undefined;
}) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const t = useOpenGeniText();
  const [copied, setCopied] = useState(false);
  return (
    // At accessibility sizes the copy button, host actions and time can be
    // wider than the bubble's column: the row wraps instead of pushing the
    // time past the screen's edge, and each line keeps a 44 pt target.
    <View
      testID={`message-footer-${align}`}
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        // A wrapping row stacks its lines from the top; centre them, so one
        // line sits where it did in the fixed 44 pt row (a time alone was
        // 15 pt higher).
        alignContent: "center",
        justifyContent: align === "end" ? "flex-end" : "flex-start",
        alignSelf: align === "end" ? "flex-end" : "flex-start",
        maxWidth: "100%",
        gap: 6,
        minHeight: 44,
      }}
    >
      {onCopy && text.trim() ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m.copyMessage}
          onPress={() => {
            onCopy(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          }}
          style={{
            width: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: theme.radius.sm,
          }}
        >
          <Icon name={copied ? "check" : "copy"} size={14} color={theme.colors["fg-subtle"]} />
        </Pressable>
      ) : null}
      {actions}
      <Text
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.xs,
          color: theme.colors["fg-subtle"],
          fontVariant: ["tabular-nums"],
          flexShrink: 1,
        }}
      >
        {nativeClockTime(t, occurredAt)}
      </Text>
    </View>
  );
}
