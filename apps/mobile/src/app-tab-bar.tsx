import {
  BAR_MAX_FONT_SCALE,
  fontStyle,
  Icon,
  nativeInboxAttentionCount,
  useNativeKeyboardFrame,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import * as Haptics from "expo-haptics";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Keyboard, Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  EDGE_SWIPE_WIDTH,
  TAB_BAR_HEIGHT,
  TAB_BAR_GAP,
  TAB_BAR_SIDE,
  tabBarBottomGap,
  tabBarHeight,
  tabBarInLayout,
  tabBarOpacity,
  tabBadge,
  tabNavigation,
  visibleAppTabs,
  type AppTab,
} from "@/app-tabs";
import { useAppInbox } from "@/inbox-store";
import { isCapturing, useMeetingRecorder } from "@/meetings";
import { dismissToHome } from "@/navigation";
import { drawerEdgeSwipe, openSessionsDrawer } from "@/sessions-drawer";
import { useSidebarHiddenEntries } from "@/use-sidebar-layout";

/** Go to one of the bar's places from `from` (null: from the side menu or a chat). */
export function openTab(from: AppTab | null, to: AppTab): void {
  const plan = tabNavigation(from, to);
  switch (plan.kind) {
    case "stay":
      return;
    case "home":
      dismissToHome();
      return;
    case "push":
      router.push(plan.path);
      return;
    case "replace":
      router.replace(plan.path);
      return;
    case "home-then-push":
      dismissToHome();
      router.push(plan.path);
  }
}

const openChatsMenu = () => openSessionsDrawer();

/**
 * One of the bar's places: its content, the pill bar under it, and a swipe
 * right from the left edge that drags the chats menu open. The content is laid out
 * above the bar, so nothing scrolls or sits under it.
 */
export function TabScreen({ tab, children }: { tab: AppTab; children: ReactNode }) {
  // The pan may only start at the left edge and must move sideways first, so
  // taps and vertical scrolls everywhere else go to the screen as before. The
  // chats menu comes out under the finger and settles where it is let go.
  const edgeSwipe = useMemo(() => drawerEdgeSwipe(EDGE_SWIPE_WIDTH), []);
  return (
    <GestureDetector gesture={edgeSwipe}>
      <View style={{ flex: 1 }} collapsable={false}>
        <View style={{ flex: 1 }}>{children}</View>
        <AppTabBar current={tab} />
      </View>
    </GestureDetector>
  );
}

/**
 * Whether the keyboard is up. iOS hears it as it starts to rise (Will), Android
 * once it is shown (Did, the only events it sends).
 */
export function useKeyboardShown(): boolean {
  const [shown, setShown] = useState(() => Keyboard.isVisible());
  useEffect(() => {
    const ios = Platform.OS === "ios";
    const show = Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", () =>
      setShown(true),
    );
    const hide = Keyboard.addListener(ios ? "keyboardWillHide" : "keyboardDidHide", () =>
      setShown(false),
    );
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return shown;
}

/**
 * The bar: a solid rounded pill just above the home indicator, as in Claude,
 * on plain page background (the content ends above it, nothing shows behind
 * it), with the place in use filled. Meetings shows a red dot while a
 * recording runs; Inbox counts what waits on the person.
 *
 * While the keyboard is up the bar steps aside, so a composer can sit right on
 * the keyboard. On iOS it keeps its room (the keyboard covers it, so nothing
 * jumps) and fades as the keyboard rises over it, frame by frame, coming back
 * as a swipe drags the keyboard away; it takes no taps meanwhile. Android
 * leaves it out until the keyboard is gone.
 */
export function AppTabBar({ current }: { current: AppTab }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const keyboardFrame = useNativeKeyboardFrame();
  const keyboardShown = useKeyboardShown();
  const barHeight = tabBarHeight(insets.bottom);
  const stepAside = useAnimatedStyle(() => {
    if (!keyboardFrame) return { opacity: keyboardShown ? 0 : 1 };
    return { opacity: tabBarOpacity(keyboardFrame.height.value, barHeight) };
  });
  const recording = isCapturing(useMeetingRecorder());
  const inbox = useAppInbox();
  const refreshInbox = inbox.refresh;
  useFocusEffect(
    useCallback(() => {
      void refreshInbox();
    }, [refreshInbox]),
  );
  const badge = tabBadge(nativeInboxAttentionCount(inbox.data));
  const tabs = visibleAppTabs(useSidebarHiddenEntries(), {
    current,
    recording,
    inboxWaiting: badge !== null,
  });
  const android = Platform.OS === "android";
  if (!tabBarInLayout({ android, keyboardShown })) return null;
  return (
    <Animated.View
      pointerEvents={keyboardShown ? "none" : "auto"}
      style={[
        {
          height: barHeight,
          paddingTop: TAB_BAR_GAP,
          paddingBottom: tabBarBottomGap(insets.bottom),
          paddingHorizontal: TAB_BAR_SIDE,
          backgroundColor: c.bg,
          alignItems: "center",
        },
        stepAside,
      ]}
    >
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          height: TAB_BAR_HEIGHT,
          padding: 4,
          width: "100%",
          maxWidth: 440,
          borderRadius: TAB_BAR_HEIGHT / 2,
          backgroundColor: android ? c["surface-2"] : c["surface-1"],
          borderWidth: StyleSheet.hairlineWidth * 2,
          borderColor: c.border,
        }}
      >
        {tabs.map((entry) => {
          const selected = entry.tab === current;
          const live = entry.tab === "meetings" && recording;
          const count = entry.tab === "inbox" ? badge : null;
          const label = live
            ? `${entry.label}, recording now`
            : count
              ? `${entry.label}, ${count} waiting`
              : entry.label;
          return (
            <Pressable
              key={entry.tab}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={label}
              onPress={() => {
                if (selected) return;
                void Haptics.selectionAsync();
                openTab(current, entry.tab);
              }}
              style={({ pressed }) => ({
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                gap: 3,
                borderRadius: (TAB_BAR_HEIGHT - 8) / 2,
                backgroundColor: selected
                  ? theme.scheme === "dark"
                    ? "rgba(255,255,255,0.12)"
                    : "rgba(0,0,0,0.06)"
                  : "transparent",
                opacity: pressed && !selected ? 0.6 : 1,
              })}
            >
              <View>
                <Icon name={entry.icon} size={22} color={selected ? c.fg : c["fg-muted"]} />
                {live ? (
                  <View
                    style={{
                      position: "absolute",
                      top: -1,
                      right: -4,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: c.danger,
                    }}
                  />
                ) : null}
                {count ? (
                  <View
                    style={{
                      position: "absolute",
                      top: -4,
                      left: 12,
                      minWidth: 16,
                      height: 16,
                      paddingHorizontal: 4,
                      borderRadius: 8,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: c["status-waiting"],
                    }}
                  >
                    <Text
                      maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                      style={{
                        ...fontStyle(theme, 600),
                        fontSize: 10,
                        lineHeight: 12,
                        color: "#fff",
                      }}
                    >
                      {count}
                    </Text>
                  </View>
                ) : null}
              </View>
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={BAR_MAX_FONT_SCALE}
                style={{
                  ...fontStyle(theme, selected ? 600 : 500),
                  fontSize: 11,
                  lineHeight: 14,
                  color: selected ? c.fg : c["fg-muted"],
                }}
              >
                {entry.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </Animated.View>
  );
}

/** The chats-menu button a place above Home shows where Back would be. */
function ChatsMenuButton() {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open chats"
      hitSlop={8}
      onPress={openChatsMenu}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name="menu" size={20} color={theme.colors.fg} />
    </Pressable>
  );
}

/**
 * Header options for a place above Home: no Back (the bar moves between
 * places) and the chats menu in its spot, as on Home.
 */
export function tabHeaderOptions(renderThemed: (node: ReactNode) => ReactNode) {
  return {
    headerBackVisible: false,
    gestureEnabled: false,
    ...(Platform.OS === "ios"
      ? {
          unstable_headerLeftItems: () => [
            {
              type: "button" as const,
              label: "Chats",
              accessibilityLabel: "Open chats",
              icon: { type: "sfSymbol" as const, name: "line.3.horizontal" as const },
              onPress: openChatsMenu,
            },
          ],
        }
      : { headerLeft: () => renderThemed(<ChatsMenuButton />) }),
  };
}
