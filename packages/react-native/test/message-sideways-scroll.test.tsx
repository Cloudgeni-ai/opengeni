import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, useLayoutEffect, type ReactNode } from "react";
import type { AgentMessageItem, UserMessageItem } from "@opengeni/react/session";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A table, code block or formula wider than its message scrolls sideways.
 *
 * On iOS, React Native's scroll view never starts scrolling while a view
 * around it is the touch's JavaScript responder
 * (RCTScrollViewComponentView `_shouldDisableScrollInteraction`), and the
 * responder is the innermost touchable under the finger. So that touchable must
 * sit inside the scroller. With the message body as the only touchable, a swipe
 * on a table did nothing at all.
 *
 * Host components are DOM stand-ins; `data-touchable` marks what takes a touch.
 */
function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: object } }) => void;
  }) {
    const { onLayout } = props;
    // Every view is as wide as a phone's message column, so a wide table scrolls.
    useLayoutEffect(() => {
      onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 40 } } });
    });
    return createElement(tag, null, props.children);
  };
}

mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  Image: host("img"),
  TextInput: host("input"),
  Modal: host("div"),
  FlatList: host("div"),
  ActivityIndicator: () => null,
  TouchableWithoutFeedback: host("span"),
  ScrollView: (props: { children?: ReactNode; horizontal?: boolean }) =>
    createElement("div", { "data-sideways": props.horizontal ? "" : undefined }, props.children),
  Pressable: (props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) =>
    createElement(
      "div",
      {
        "data-touchable": "",
        onClick: (event: { stopPropagation(): void }) => {
          event.stopPropagation();
          props.onPress?.();
        },
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    ),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: {
    create: (styles: unknown) => styles,
    flatten: (style: unknown) => style,
    hairlineWidth: 1,
  },
  Keyboard: {
    isVisible: () => false,
    dismiss: () => {},
    addListener: () => ({ remove: () => {} }),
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
    timing: () => ({ start: () => {}, stop: () => {} }),
    spring: () => ({ start: () => {}, stop: () => {} }),
    loop: () => ({ start: () => {}, stop: () => {} }),
    sequence: () => ({ start: () => {}, stop: () => {} }),
  },
  Easing: { out: () => (value: number) => value, quad: (value: number) => value },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  ActionSheetIOS: { showActionSheetWithOptions: () => {} },
  Alert: { alert: () => {} },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  Linking: { openURL: async () => {} },
  AccessibilityInfo: { addEventListener: () => ({ remove: () => {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
}));
mock.module("react-native-fit-image", () => ({ default: host("img") }));
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    SvgXml: host("svg"),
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
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutDown: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => ({ state: { value: 0 }, height: { value: 0 } }),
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

const { createWebMarkdownRenderer } = await import("../src/timeline/markdown");
const { AgentMessageRow } = await import("../src/timeline/message-timeline/agent-messages");
const { UserMessageRow } = await import("../src/timeline/message-timeline/user-messages");

const TEXT = [
  "| Region | What happened | Next step |",
  "| --- | --- | --- |",
  "| North | Two large renewals closed early and trials went up more than planned. | Move the trial emails to the new template before March. |",
  "",
  "```sql",
  "select region, owner, sum(revenue) from sales group by region, owner order by region",
  "```",
  "",
  "$$",
  "a + b + c + d + e + f + g + h + i + j + k + l + m + n + o + p",
  "$$",
].join("\n");

const context = {
  renderMarkdown: createWebMarkdownRenderer({ onCopy: () => {} }),
  onCopy: () => {},
  latestReplyId: "another-reply",
  screenReader: false,
} as unknown as Parameters<typeof AgentMessageRow>[0]["context"];
const agent = (streaming: boolean) =>
  ({
    kind: "agent-message",
    id: "reply",
    text: TEXT,
    streaming,
    occurredAt: "2026-01-05T10:00:00.000Z",
  }) as unknown as AgentMessageItem;
const user = {
  kind: "user-message",
  id: "prompt",
  text: TEXT,
  resources: [],
  occurredAt: "2026-01-05T10:00:00.000Z",
} as unknown as UserMessageItem;

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

async function render(row: ReactNode) {
  const view = await renderComponent(<>{row}</>);
  unmount = () => view.unmount();
  // Later blocks of a message mount on the following frames.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  return view.container;
}

function words(container: Element, text: string): Element {
  const found = [...container.querySelectorAll("span")].filter((span) =>
    span.textContent?.includes(text),
  );
  return found[found.length - 1]!;
}

/** Whether a swipe that starts on `element` scrolls the sideways scroller around it on iOS. */
function swipeScrolls(element: Element): boolean {
  const scroller = element.closest("[data-sideways]");
  const responder = element.closest("[data-touchable]");
  return scroller !== null && (responder === null || scroller.contains(responder));
}

describe("content wider than its message scrolls sideways", () => {
  const rows: [string, () => ReactNode][] = [
    ["a finished reply", () => <AgentMessageRow item={agent(false)} context={context} />],
    ["a streaming reply", () => <AgentMessageRow item={agent(true)} context={context} />],
    ["the person's own message", () => <UserMessageRow item={user} context={context} />],
  ];
  for (const [name, row] of rows) {
    test(`in ${name}: tables, code and formulas`, async () => {
      const container = await render(row());
      expect(swipeScrolls(words(container, "Two large renewals"))).toBe(true);
      expect(swipeScrolls(words(container, "select region"))).toBe(true);
      expect(swipeScrolls(container.querySelector("svg")!)).toBe(true);
    });
  }

  test("a table keeps its place while the reply goes on below it", async () => {
    const row = (more: string) => (
      <AgentMessageRow item={{ ...agent(true), text: `${TEXT}\n\n${more}` }} context={context} />
    );
    const view = await renderComponent(row("The"));
    unmount = () => view.unmount();
    const scroller = words(view.container, "Two large renewals").closest("[data-sideways]");
    await view.rerender(row("The north grew"));
    // The same scroller, so the reader's scroll position and the columns stay.
    expect(words(view.container, "The north grew")).toBeDefined();
    expect(words(view.container, "Two large renewals").closest("[data-sideways]")).toBe(scroller);
  });

  test("a tap on a table still shows the message's copy and time", async () => {
    const container = await render(<AgentMessageRow item={agent(false)} context={context} />);
    const before = container.innerHTML.length;
    await act(async () => {
      words(container, "Two large renewals").dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(container.innerHTML.length).toBeGreaterThan(before);
  });
});
