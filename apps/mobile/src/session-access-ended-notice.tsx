import { accessEndedEffect, accessEndedText } from "@opengeni/react/session-admin-access-model";
import { fontStyle, Icon, useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import { Pressable, Text, View } from "react-native";
import { NativeMenu } from "@/native-menu";
import type { SessionFullAccess } from "@/session-full-access";
import { fullAccessDurationActions } from "@/session-full-access-menu";

/** Says above the chat that its full access reached its time limit, to the person who gave it. */
export function SessionAccessEndedNotice(props: {
  access: SessionFullAccess;
  /** A chosen time limit, as from the session menu. */
  onAction: (event: string) => void;
  onDismiss: () => void;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { state } = props.access;
  if (!state.ended) return null;
  const text = { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 };
  return (
    <View
      testID="session-access-ended"
      accessibilityLiveRegion="polite"
      style={{
        flexDirection: "row",
        gap: 8,
        marginHorizontal: 12,
        marginTop: 4,
        marginBottom: 4,
        paddingHorizontal: 12,
        paddingTop: 10,
        paddingBottom: 4,
        borderRadius: theme.radius.md,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c["surface-1"],
      }}
    >
      <View style={{ paddingTop: 2 }}>
        <Icon scaleWithText name="circle-alert" size={14} color={c["status-waiting"]} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ ...text, color: c["fg-muted"] }}>
          <Text style={{ ...text, ...fontStyle(theme, 500), color: c.fg }}>
            {accessEndedText(state.ended)}
          </Text>{" "}
          {accessEndedEffect(state)}
        </Text>
        <View
          style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 20 }}
        >
          {state.canGrant ? (
            <NativeMenu
              actions={fullAccessDurationActions(state.ended.reach)}
              onPressAction={({ nativeEvent }) => props.onAction(nativeEvent.event)}
            >
              <View
                accessible
                accessibilityRole="button"
                accessibilityLabel="Give full access again"
                style={{ minHeight: 44, justifyContent: "center" }}
              >
                <Text
                  style={{
                    ...text,
                    ...fontStyle(theme, 500),
                    color: c.fg,
                    textDecorationLine: "underline",
                  }}
                >
                  Give it again
                </Text>
              </View>
            </NativeMenu>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
            onPress={props.onDismiss}
            hitSlop={8}
            style={({ pressed }) => ({
              minHeight: 44,
              justifyContent: "center",
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text
              style={{
                ...text,
                ...fontStyle(theme, 500),
                color: c["fg-muted"],
                textDecorationLine: "underline",
              }}
            >
              Dismiss
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
