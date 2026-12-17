import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { OpenGeniMessagesProvider } from "@opengeni/react/messages";
import type { SessionEvent } from "@opengeni/sdk";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The phone timeline shows a capacity wait in the host's words, from the same
 * projection as the web: never the English sentence the server recorded, for
 * a reason the client knows, an older wait code, or a reason newer than the
 * client. Host components are DOM stand-ins.
 */
function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
  }) {
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-testid": props.testID,
      },
      props.children,
    );
  };
}

type ScrollProps = { children?: ReactNode };

mock.module("react-native", () => {
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    onLongPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        // A long press: React Native presses on release unless onLongPress is set.
        onContextMenu: () => (props.onLongPress ? props.onLongPress() : props.onPress?.()),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  const ScrollView = forwardRef(function ScrollView(props: ScrollProps, ref) {
    useImperativeHandle(ref, () => ({
      scrollTo: () => undefined,
      scrollToEnd: () => undefined,
    }));
    return createElement("div", { "data-testid": "conversation" }, props.children);
  });
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView,
    ActivityIndicator: () => null,
    Pressable,
    TextInput: host("input"),
    Platform: {
      OS: "ios",
      select: (options: Record<string, unknown>) => options.ios,
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: host("div"),
    KeyboardAvoidingView: host("div"),
    Keyboard: {
      isVisible: () => false,
      metrics: () => undefined,
      addListener: () => ({ remove: () => {} }),
      dismiss: () => {},
    },
    Animated: {
      View: host("div"),
      Text: host("span"),
      Value: class AnimatedValue {
        interpolate() {
          return "transparent";
        }
        setValue() {}
        stopAnimation() {}
      },
      add: () => 0,
      loop: () => ({ start: () => {}, stop: () => {} }),
      sequence: () => ({ start: () => {}, stop: () => {} }),
      spring: () => ({ start: () => {}, stop: () => {} }),
      timing: () => ({ start: () => {}, stop: () => {} }),
    },
    Easing: {
      out: () => (value: number) => value,
      cubic: (value: number) => value,
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    Alert: { alert: () => {} },
    AppState: {
      addEventListener: () => ({ remove: () => {} }),
      currentState: "active",
    },
    FlatList: host("div"),
    Image: host("img"),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      isScreenReaderEnabled: async () => false,
      addEventListener: () => ({ remove: () => {} }),
    },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  };
});
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    Circle: nothing,
    Defs: nothing,
    Line: nothing,
    LinearGradient: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
    Stop: nothing,
  };
});
const layoutAnimation = {
  duration: () => layoutAnimation,
  delay: () => layoutAnimation,
};
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: {
    linear: (value: number) => value,
    inOut: () => (value: number) => value,
  },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutDown: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: 0 } }),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
mock.module("react-native-webview", () => ({ WebView: host("div") }));
mock.module("expo-glass-effect", () => ({
  GlassView: host("div"),
  isLiquidGlassAvailable: () => false,
}));
mock.module("expo-file-system", () => ({ Directory: Object, File: Object, Paths: {} }));

registerDom();

const { MessageTimeline } = await import("../src/timeline/message-timeline");

const RECORDED = "The model provider is out of API credits (recorded server text).";

function waitEvents(payload: Record<string, unknown>): SessionEvent[] {
  return [
    { type: "user.message", payload: { text: "Hello" }, turnId: null },
    { type: "turn.started", payload: {}, turnId: "turn-1" },
    {
      type: "turn.capacity_waiting",
      payload: { error: RECORDED, detail: RECORDED, ...payload },
      turnId: "turn-1",
    },
    { type: "session.status.changed", payload: { status: "waiting_capacity" }, turnId: "turn-1" },
  ].map(
    (event, index) =>
      ({
        id: `evt-${index + 1}`,
        workspaceId: "ws-1",
        sessionId: "session-1",
        sequence: index + 1,
        occurredAt: new Date(1718000000000 + index * 1000).toISOString(),
        ...event,
      }) as SessionEvent,
  );
}

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

async function shown(payload: Record<string, unknown>): Promise<string> {
  const view = await renderComponent(
    <OpenGeniMessagesProvider
      locale="nb"
      messages={{
        "lib.subscriptionFailure.apiKeyCreditsExhausted": "Leverandøren er tom for API-kreditt.",
        "lib.subscriptionFailure.waitAccountNeedsSignIn": "Kontoen må logges inn på nytt.",
        "lib.subscriptionFailure.waitNeedsAttention": "En konto trenger tilsyn.",
      }}
    >
      <MessageTimeline events={waitEvents(payload)} onCopy={() => {}} />
    </OpenGeniMessagesProvider>,
  );
  unmount = () => view.unmount();
  await flush(20);
  return view.container.textContent ?? "";
}

describe("phone timeline: a capacity wait reads in the host's words", () => {
  test.each([
    [
      { code: "provider_quota_exhausted", waitReason: "api_key_credits_exhausted" },
      "Leverandøren er tom for API-kreditt.",
    ],
    [{ provider: "claude", code: "claude_relogin_required" }, "Kontoen må logges inn på nytt."],
    [{ waitReason: "a_future_reason", actionRequired: true }, "En konto trenger tilsyn."],
  ] as const)("%j", async (payload, worded) => {
    const text = await shown(payload);
    expect(text).toContain(worded);
    expect(text).not.toContain(RECORDED);
  });
});
