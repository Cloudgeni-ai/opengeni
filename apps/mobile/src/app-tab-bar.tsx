import {
  BAR_MAX_FONT_SCALE,
  fontStyle,
  Icon,
  nativeInboxHasUpdates,
  useNativeKeyboardFrame,
  useNativeTimelineTheme,
} from "@opengeni/react-native/timeline";
import * as Haptics from "expo-haptics";
import { router, useFocusEffect, useNavigation } from "expo-router";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { useAnimatedReaction, useAnimatedStyle } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import {
  EDGE_SWIPE_WIDTH,
  TAB_BAR_HEIGHT,
  TAB_BAR_GAP,
  TAB_BAR_SIDE,
  tabBarBottomGap,
  tabBarHeight,
  tabBarInLayout,
  tabBarOpacity,
  tabBarStepAsideHeight,
  tabBadge,
  tabNavigation,
  visibleAppTabs,
  type AppTab,
} from "@/app-tabs";
import { useAppInbox, useInboxAttention } from "@/inbox-store";
import { useKeyboardShown } from "@/keyboard-frame";
import { isCapturing, useMeetingRecorder } from "@/meetings";
import { dismissToHome } from "@/navigation";
import { closePage } from "@/close-page";
import { useOverSheet } from "@/over-sheet";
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
  // Over a sheet the menu would come out behind it.
  const overSheet = useOverSheet();
  const edgeSwipe = useMemo(
    () => (overSheet ? Gesture.Pan().enabled(false) : drawerEdgeSwipe(EDGE_SWIPE_WIDTH)),
    [overSheet],
  );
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
 * Whether the bar has stepped aside for the keyboard: a keyboard tall enough
 * to cover half of it is up. The bar and the screens above it (Home's
 * composer) share this one rule, so they never disagree.
 */
export function useTabBarSteppedAside(): boolean {
  return useKeyboardShown(tabBarStepAsideHeight(useSafeAreaInsets().bottom));
}

/**
 * The bar: a solid rounded pill just above the home indicator, as in Claude,
 * on plain page background (the content ends above it, nothing shows behind
 * it), with the place in use filled. Meetings shows a red dot while a
 * recording runs; Inbox counts what waits on the person, or shows a dot for
 * unread updates.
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
  const keyboardShown = useTabBarSteppedAside();
  const barHeight = tabBarHeight(insets.bottom);
  const stepAsideHeight = tabBarStepAsideHeight(insets.bottom);
  const stepAside = useAnimatedStyle(() => {
    if (!keyboardFrame) return { opacity: keyboardShown ? 0 : 1 };
    return { opacity: tabBarOpacity(keyboardFrame.height.value, barHeight) };
  });
  // On iOS the bar takes taps exactly while it shows: the same live keyboard
  // height as its fade decides, so it is never visible but dead as the
  // keyboard rises or a swipe drags it away.
  const [faded, setFaded] = useState(false);
  useAnimatedReaction(
    () => (keyboardFrame ? keyboardFrame.height.value >= stepAsideHeight : false),
    (now, before) => {
      if (now !== before) scheduleOnRN(setFaded, now);
    },
    [keyboardFrame, stepAsideHeight],
  );
  const ignoresTaps = keyboardFrame ? faded : keyboardShown;
  const recording = isCapturing(useMeetingRecorder());
  const inbox = useAppInbox();
  const refreshInbox = inbox.refresh;
  useFocusEffect(
    useCallback(() => {
      void refreshInbox();
    }, [refreshInbox]),
  );
  const badge = tabBadge(useInboxAttention());
  const updates = badge === null && nativeInboxHasUpdates(inbox.data);
  const tabs = visibleAppTabs(useSidebarHiddenEntries(), {
    current,
    recording,
    // A hidden Inbox comes back for its number or its dot: it is the phone's
    // only way to show either.
    inboxWaiting: badge !== null || updates,
  });
  const android = Platform.OS === "android";
  if (!tabBarInLayout({ android, keyboardShown })) return null;
  return (
    <Animated.View
      pointerEvents={ignoresTaps ? "none" : "auto"}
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
          const dot = entry.tab === "inbox" && updates;
          const label = live
            ? `${entry.label}, recording now`
            : count
              ? `${entry.label}, ${count} waiting`
              : dot
                ? `${entry.label}, new changes`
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
                {live || dot ? (
                  <View
                    style={{
                      position: "absolute",
                      top: -1,
                      right: -4,
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: live ? c.danger : c["status-waiting"],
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

function CornerButton(props: { icon: "menu" | "x"; label: string; onPress: () => void }) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={8}
      onPress={props.onPress}
      style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
    >
      <Icon name={props.icon} size={20} color={theme.colors.fg} />
    </Pressable>
  );
}

function ChatsMenuButton() {
  return <CornerButton icon="menu" label="Open chats" onPress={openChatsMenu} />;
}

/**
 * What a place above Home shows where Back would be, when it draws its own header:
 * the chats menu. That opens behind a sheet, so over one it is Close.
 */
export function TabCornerButton() {
  const navigation = useNavigation();
  if (!useOverSheet()) return <ChatsMenuButton />;
  return <CornerButton icon="x" label="Close" onPress={() => closePage(navigation)} />;
}

/**
 * Header options for a place above Home: no Back (the bar moves between
 * places) and the chats menu in its spot, as on Home. Over a sheet the menu
 * would open behind it, so there the place has Close, like any page.
 */
export function useTabHeaderOptions(renderThemed: (node: ReactNode) => ReactNode) {
  if (useOverSheet()) return {};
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
