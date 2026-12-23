import { fontStyle, Icon, useNativeTimelineTheme } from "@opengeni/react-native/timeline";
import * as Haptics from "expo-haptics";
import { usePathname } from "expo-router";
import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import {
  AccessibilityInfo,
  BackHandler,
  Dimensions,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  makeMutable,
  useAnimatedStyle,
  withSpring,
  type SharedValue,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { scheduleOnRN } from "react-native-worklets";
import {
  DRAWER_SCRIM_OPACITY,
  drawerPanelOffset,
  drawerPanelWidth,
  drawerProgressFromDrag,
  drawerSettlesOpen,
} from "@/sessions-drawer-model";
import { createDrawerStore } from "@/sessions-drawer-store";
import { SessionsMenu } from "@/sessions-menu";
import { AppThemeProvider } from "@/theme";

/*
 * The chats menu behind the top-left button is a side drawer over the whole
 * app, header included, as in Claude and ChatGPT. It follows the finger: a
 * swipe right from a place's left edge drags it open (`useDrawerEdgeSwipe`), a
 * swipe left on it or on the dimmed page drags it closed, and release settles
 * it by position and speed. A pushed page could only slide in on its own and
 * leave with a tap, since the native stack's back swipe runs the other way.
 */

/** 0 closed … 1 open. Gestures write it on the UI thread. */
const progress: SharedValue<number> = makeMutable(0);
/** Where a drag began, so it moves the drawer from there. */
const dragFrom: SharedValue<number> = makeMutable(0);
const panelWidth: SharedValue<number> = makeMutable(
  drawerPanelWidth(Dimensions.get("window").width),
);

const store = createDrawerStore();

/**
 * Sheets that open over the drawer and come back to it. iOS presents them
 * natively above the app; on Android they render in the navigator, under the
 * drawer, so there the drawer closes for them like for any other page.
 */
const OPENS_OVER_DRAWER = new Set(Platform.OS === "ios" ? ["/workspaces", "/add-account"] : []);

const SETTLE = {
  damping: 32,
  stiffness: 320,
  mass: 1,
  overshootClamping: true,
} as const;

function settle(open: boolean, velocity = 0) {
  "worklet";
  const width = panelWidth.value;
  progress.value = withSpring(
    open ? 1 : 0,
    { ...SETTLE, velocity: velocity / Math.max(1, width) },
    (finished) => {
      if (finished && !open) scheduleOnRN(hide);
    },
  );
}

function show() {
  Keyboard.dismiss();
  store.show();
}
function hide() {
  if (progress.value === 0) store.hide();
}

/** Opens the chats menu; with `search` it opens ready to type. */
export function openSessionsDrawer(options: { search?: boolean } = {}): void {
  show();
  if (options.search) store.requestSearch();
  settle(true);
}

export function closeSessionsDrawer(): void {
  if (!store.get().visible) return;
  settle(false);
}

/** Whether the drawer is shown. */
export function useSessionsDrawerVisible(): boolean {
  return useSyncExternalStore(store.subscribe, () => store.get().visible);
}

/** Wraps the app's navigator so screen readers skip it while the drawer is shown. */
export function SessionsDrawerBackdrop(props: { children: ReactNode }) {
  const hidden = useSessionsDrawerVisible();
  return (
    <View
      style={{ flex: 1 }}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
    >
      {props.children}
    </View>
  );
}

function haptic() {
  void Haptics.selectionAsync();
}

/**
 * The swipe right from a place's left edge: the drawer comes out under the
 * finger and settles on release. `edgeWidth` bounds where it may start.
 */
export function drawerEdgeSwipe(edgeWidth: number) {
  return (
    Gesture.Pan()
      // iOS only: on Android the system's back gesture owns the left edge.
      .enabled(Platform.OS === "ios")
      .hitSlop({ left: 0, width: edgeWidth })
      .activeOffsetX(12)
      .failOffsetY([-16, 16])
      .onStart(() => {
        dragFrom.value = progress.value;
        scheduleOnRN(show);
      })
      .onUpdate((event) => {
        progress.value = drawerProgressFromDrag({
          from: dragFrom.value,
          dx: event.translationX,
          width: panelWidth.value,
        });
      })
      .onEnd((event) => {
        const open = drawerSettlesOpen({
          progress: progress.value,
          vx: event.velocityX,
        });
        if (open) scheduleOnRN(haptic);
        settle(open, event.velocityX);
      })
  );
}

/** A swipe left on the open drawer or the page beside it drags it closed. */
function drawerCloseSwipe() {
  return Gesture.Pan()
    .activeOffsetX(-12)
    .failOffsetY([-14, 14])
    .onStart(() => {
      dragFrom.value = progress.value;
    })
    .onUpdate((event) => {
      progress.value = drawerProgressFromDrag({
        from: dragFrom.value,
        dx: event.translationX,
        width: panelWidth.value,
      });
    })
    .onEnd((event) => {
      settle(drawerSettlesOpen({ progress: progress.value, vx: event.velocityX }), event.velocityX);
    });
}

/** The drawer itself; render once, after the app's navigator, so it covers its header. */
export function SessionsDrawerHost() {
  const drawer = useSyncExternalStore(store.subscribe, store.get);
  const closeSwipe = useMemo(drawerCloseSwipe, []);
  const { width } = useWindowDimensions();
  useEffect(() => {
    panelWidth.value = drawerPanelWidth(width);
  }, [width]);
  // Leaving for another page (a chat, Settings) closes it; the workspace and
  // account sheets open over it.
  const pathname = usePathname();
  const shownAt = useRef<string | null>(null);
  useEffect(() => {
    if (!drawer.visible) {
      shownAt.current = null;
      return;
    }
    if (shownAt.current === null) shownAt.current = pathname;
    else if (pathname !== shownAt.current && !OPENS_OVER_DRAWER.has(pathname)) {
      closeSessionsDrawer();
    }
  }, [drawer.visible, pathname]);
  useEffect(() => {
    if (!drawer.visible || Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      closeSessionsDrawer();
      return true;
    });
    return () => sub.remove();
  }, [drawer.visible]);
  const scrim = useAnimatedStyle(() => ({
    opacity: progress.value * DRAWER_SCRIM_OPACITY,
  }));
  const panel = useAnimatedStyle(() => ({
    width: panelWidth.value,
    transform: [{ translateX: drawerPanelOffset(progress.value, panelWidth.value) }],
  }));
  if (!drawer.visible) return null;
  return (
    <AppThemeProvider>
      <GestureDetector gesture={closeSwipe}>
        <View
          style={StyleSheet.absoluteFill}
          accessibilityViewIsModal
          onAccessibilityEscape={closeSessionsDrawer}
        >
          <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: "#000" }, scrim]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close sessions"
              onPress={closeSessionsDrawer}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
          <DrawerPanel style={panel} refresh={drawer.refresh} focusSearch={drawer.focusSearch} />
        </View>
      </GestureDetector>
    </AppThemeProvider>
  );
}

function DrawerPanel(props: {
  style: ReturnType<typeof useAnimatedStyle>;
  refresh: number;
  focusSearch: number;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  // Screen readers start on the drawer's title.
  const title = useRef<Text>(null);
  useEffect(() => {
    const handle = setTimeout(() => {
      if (title.current) AccessibilityInfo.sendAccessibilityEvent(title.current, "focus");
    }, 50);
    return () => clearTimeout(handle);
  }, []);
  return (
    <Animated.View
      style={[
        {
          position: "absolute",
          top: 0,
          bottom: 0,
          left: 0,
          backgroundColor: c.bg,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderRightColor: c.border,
        },
        props.style,
      ]}
    >
      <SessionsMenu
        refreshSignal={props.refresh}
        focusSearchSignal={props.focusSearch}
        onLeave={closeSessionsDrawer}
        topInset={insets.top}
        header={
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              minHeight: 44,
              paddingLeft: 8,
            }}
          >
            <Text
              ref={title}
              accessibilityRole="header"
              style={{
                ...fontStyle(theme, 600),
                flex: 1,
                fontSize: 17,
                color: c.fg,
              }}
            >
              Sessions
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close sessions"
              hitSlop={8}
              onPress={closeSessionsDrawer}
              style={({ pressed }) => ({
                width: 44,
                height: 44,
                // The cross ends where the rows' times and arrows do.
                marginRight: -4,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: theme.radius.md,
                backgroundColor: pressed ? c.hover : "transparent",
              })}
            >
              <Icon name="x" size={20} color={c["fg-muted"]} />
            </Pressable>
          </View>
        }
      />
    </Animated.View>
  );
}
