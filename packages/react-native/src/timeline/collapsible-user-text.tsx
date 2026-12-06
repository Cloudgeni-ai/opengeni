import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useNativeTimelineMessages } from "./messages";
import { withAlpha } from "./primitives";
import { fontStyle, useNativeTimelineTheme } from "./theme";
import { TEXT_CONTROL_SLOP } from "./touch-target";

/** Web's phone clamp for long user messages (max-h-56). */
export const USER_MESSAGE_COLLAPSED_PX = 224;

/**
 * Web's long-message disclosure: a sent message taller than the phone clamp
 * shows its top with a fade and "Show more"; the full text stays mounted.
 */
export function CollapsibleUserText({ children }: { children: ReactNode }) {
  const theme = useNativeTimelineTheme();
  const m = useNativeTimelineMessages();
  const [height, setHeight] = useState(0);
  const [expanded, setExpanded] = useState(false);
  // A little slack so a message just over the clamp isn't hidden behind a control.
  const collapsible = height > USER_MESSAGE_COLLAPSED_PX + 48;
  const collapsed = collapsible && !expanded;
  const surface = theme.colors["surface-2"];
  return (
    <View>
      {/* The clip is a scroll container to layout (it still only clips; nothing
          scrolls). With `hidden`, layout measures the content against the
          clip's max height, so the text was laid out 224 pt tall and iOS drew
          what didn't fit squeezed onto the last line, cut mid-word at the
          edge. A scroll container lays its content out at its own height, so
          the text keeps its lines, the clip shows the top of them, and the
          height measured below stays true while collapsed: the collapse is
          re-decided whenever it changes, such as after a text-size change. */}
      <View
        testID="user-message-clip"
        style={collapsed ? { maxHeight: USER_MESSAGE_COLLAPSED_PX, overflow: "scroll" } : null}
      >
        <View
          testID="user-message-content"
          onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
        >
          {children}
        </View>
        {collapsed ? (
          <View
            pointerEvents="none"
            style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 48 }}
          >
            {[0.25, 0.5, 0.75, 0.95].map((alpha) => (
              <View key={alpha} style={{ flex: 1, backgroundColor: withAlpha(surface, alpha) }} />
            ))}
          </View>
        ) : null}
      </View>
      {collapsible ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          hitSlop={TEXT_CONTROL_SLOP}
          onPress={() => setExpanded((value) => !value)}
          style={{ alignSelf: "flex-start", paddingTop: 6 }}
        >
          <Text
            style={{
              ...fontStyle(theme, 500),
              fontSize: theme.size.sm,
              color: theme.colors["fg-muted"],
            }}
          >
            {expanded ? m.showLess : m.showMore}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
