import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import type { SessionEvent } from "@opengeni/sdk";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * With the keyboard up in a chat, a tap anywhere in the conversation that is
 * not on a control puts the keyboard away and blurs the composer, as in
 * Messages. Controls still work on the first tap, and a long press (selecting
 * text) leaves everything as it is.
 *
 * On the phone (15 Dec 2026) only a fast swipe down brought the keyboard back
 * down: message bodies had become tap targets (a tap shows their copy and
 * time), and a scroll view with keyboardShouldPersistTaps="handled" leaves the
 * keyboard up for any tap a child takes.
 *
 * The scroll view stand-in follows React Native's rule for "handled": a tap
 * that no touchable inside it takes (a Pressable here, drawn as a button)
 * blurs the focused input, while a tap a touchable takes is that touchable's
 * alone. Host components are DOM stand-ins.
 */
let keyboardUp = false;
let dismissals = 0;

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

type ScrollProps = {
  children?: ReactNode;
  keyboardShouldPersistTaps?: string;
  keyboardDismissMode?: string;
};
let scrollProps: ScrollProps | undefined;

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
    scrollProps = props;
    useImperativeHandle(ref, () => ({
      scrollTo: () => undefined,
      scrollToEnd: () => undefined,
    }));
    return createElement(
      "div",
      {
        "data-testid": "conversation",
        onClick: (event: { target: EventTarget | null }) => {
          // React Native's "handled": only a tap no touchable took blurs the input.
          const target = event.target as Element | null;
          const handled = target?.closest("button") != null;
          if (props.keyboardShouldPersistTaps === "handled" && keyboardUp && !handled) {
            dismissals += 1;
            keyboardUp = false;
          }
        },
      },
      props.children,
    );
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
      isVisible: () => keyboardUp,
      metrics: () => (keyboardUp ? { screenY: 500, height: 344 } : undefined),
      addListener: () => ({ remove: () => {} }),
      dismiss: () => {
        dismissals += 1;
        keyboardUp = false;
      },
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

let sequence = 0;
function event(type: string, payload: unknown, turnId: string | null = "turn-1"): SessionEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(1718000000000 + sequence * 1000).toISOString(),
    turnId,
  } as SessionEvent;
}

function conversation(): SessionEvent[] {
  sequence = 0;
  const exchange = (turn: string, question: string, answer: string) => [
    event("user.message", { text: question }, null),
    event("turn.started", {}, turn),
    event("agent.message.completed", { text: answer, messageId: `${turn}-answer` }, turn),
    event("turn.completed", { output: answer }, turn),
  ];
  return [
    ...exchange("turn-1", "First question", "First answer"),
    ...exchange("turn-2", "Second question", "Latest answer"),
  ];
}

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  keyboardUp = false;
  dismissals = 0;
});

async function render(props: { onCopy?: (text: string) => void } = {}) {
  const view = await renderComponent(
    <MessageTimeline events={conversation()} onCopy={props.onCopy ?? (() => {})} />,
  );
  unmount = () => view.unmount();
  await flush(20);
  const container = view.container;
  return {
    container,
    copies: () => container.querySelectorAll('[aria-label="Copy message"]').length,
    /** The innermost element showing exactly `text`: the words a finger lands on. */
    words: (text: string) =>
      [...container.querySelectorAll("span")].find((span) => span.textContent === text)!,
    tap: async (element: Element) => {
      await act(async () => {
        element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    },
    longPress: async (element: Element) => {
      await act(async () => {
        element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      });
    },
  };
}

describe("phone chat: a tap on the conversation puts the keyboard away", () => {
  test("the conversation dismisses taps no control takes, and swiping down drags the keyboard", async () => {
    await render();
    expect(scrollProps?.keyboardShouldPersistTaps).toBe("handled");
    expect(scrollProps?.keyboardDismissMode).toBe("interactive");
  });

  test("a tap on empty conversation space puts the keyboard away", async () => {
    const screen = await render();
    keyboardUp = true;
    await screen.tap(screen.container.querySelector('[data-testid="conversation"]')!);
    expect(dismissals).toBe(1);
    expect(keyboardUp).toBe(false);
  });

  for (const text of ["First question", "First answer", "Second question", "Latest answer"]) {
    test(`a tap on the words of "${text}" puts the keyboard away and nothing else`, async () => {
      const screen = await render();
      const before = screen.copies();
      keyboardUp = true;
      await screen.tap(screen.words(text));
      expect(dismissals).toBe(1);
      expect(keyboardUp).toBe(false);
      // The tap was for the keyboard: no copy and time row opens under it.
      expect(screen.copies()).toBe(before);
    });
  }

  test("with the keyboard down, a tap on a message still shows its copy and time", async () => {
    const screen = await render();
    expect(screen.copies()).toBe(1);
    await screen.tap(screen.words("First answer"));
    expect(screen.copies()).toBe(2);
    expect(dismissals).toBe(0);
  });

  test("a control takes its own first tap and leaves the keyboard up", async () => {
    const copied: string[] = [];
    const screen = await render({ onCopy: (text) => copied.push(text) });
    keyboardUp = true;
    await screen.tap(screen.container.querySelector('[aria-label="Copy message"]')!);
    expect(copied).toEqual(["Latest answer"]);
    expect(dismissals).toBe(0);
    expect(keyboardUp).toBe(true);
  });

  test("a long press on a message's words (selecting text) leaves the keyboard and the row alone", async () => {
    const screen = await render();
    keyboardUp = true;
    for (const text of ["First answer", "Latest answer", "First question"]) {
      await screen.longPress(screen.words(text));
    }
    expect(dismissals).toBe(0);
    expect(keyboardUp).toBe(true);
    expect(screen.copies()).toBe(1);
  });
});
