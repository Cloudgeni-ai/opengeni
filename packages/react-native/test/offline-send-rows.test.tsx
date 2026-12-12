import { expect, mock, test } from "bun:test";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import type { TimelineItem } from "@opengeni/react/session";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A message still on the device says why it waits (no connection, or an
 * earlier message first), quietly under the bubble. A failed one offers
 * Edit, Retry and Remove in its error line, as on web. Host components are
 * DOM stand-ins.
 */
type Recorded = { props: Record<string, unknown>; clears: number };
const inputs = new Map<string, Recorded>();
type Layout = { nativeEvent: { layout: { y: number; height: number } } };
type Scroll = {
  nativeEvent: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  };
};
type ScrollProps = {
  children?: ReactNode;
  onLayout(event: Layout): void;
  onContentSizeChange(width: number, height: number): void;
  onScrollBeginDrag(): void;
  onScroll(event: Scroll): void;
  onScrollEndDrag(event: Scroll): void;
  onMomentumScrollEnd(event: Scroll): void;
};
const scrollOffsets: number[] = [];
/** The timeline's scroll view, so a test can scroll it as a reader would. */
let scrollView: ScrollProps | null = null;
/** Each test-identified view's layout handler, so a test can lay it out. */
const layoutHandlers = new Map<string, (event: Layout) => void>();
/** The system text size a test reads with. */
let fontScale = 1;

function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
    onLayout?: (event: Layout) => void;
  }) {
    if (props.testID && props.onLayout) layoutHandlers.set(props.testID, props.onLayout);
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

mock.module("react-native", () => {
  const TextInput = forwardRef(function TextInput(props: Record<string, unknown>, ref) {
    const key = String(props.testID ?? props.accessibilityLabel);
    const entry = inputs.get(key) ?? { props, clears: 0 };
    entry.props = props;
    inputs.set(key, entry);
    useImperativeHandle(ref, () => ({
      clear: () => {
        entry.clears += 1;
      },
      focus: () => undefined,
    }));
    return createElement("input", {
      "data-key": key,
      "aria-label": props.accessibilityLabel,
    });
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "true" : undefined,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView: forwardRef(function ScrollView(props: ScrollProps, ref) {
      scrollView = props;
      useImperativeHandle(ref, () => ({
        scrollTo: ({ y }: { y: number }) => scrollOffsets.push(y),
        scrollToEnd: () => scrollOffsets.push(Number.POSITIVE_INFINITY),
      }));
      return createElement("div", {}, props.children);
    }),
    ActivityIndicator: () => null,
    Pressable,
    TextInput,
    Platform: {
      OS: "ios",
      select: (options: Record<string, unknown>) => options.ios,
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    // Bun keeps one "react-native" module per test process: expose every
    // export a later test file's component graph links against.
    Modal: host("div"),
    KeyboardAvoidingView: host("div"),
    Keyboard: {
      isVisible: () => false,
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
      addEventListener: () => ({ remove: () => {} }),
    },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale }),
  };
});
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    // Only the drawing surface is a DOM stand-in, so a test can find the orb.
    default: (props: { testID?: string; width?: number }) =>
      createElement("svg", { "data-testid": props.testID, width: props.width }),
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

function userMessage(
  id: string,
  text: string,
  delivery: NonNullable<Extract<TimelineItem, { kind: "user-message" }>["delivery"]>,
): TimelineItem {
  return {
    kind: "user-message",
    id: `optimistic:${id}`,
    reconciliationKey: `user-message:${id}`,
    text,
    annotations: [],
    resources: [],
    tools: [],
    occurredAt: new Date(1718000000000).toISOString(),
    delivery,
  } as TimelineItem;
}

function buttons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll("button")];
}

/** Lay out the marker after the newest row, ending at `y` in the content. */
async function newestEndsAt(y: number) {
  await act(async () =>
    layoutHandlers.get("timeline-newest-end")!({ nativeEvent: { layout: { y, height: 0 } } }),
  );
}

async function viewportOf(height: number) {
  await act(async () => scrollView!.onLayout({ nativeEvent: { layout: { y: 0, height } } }));
}

test("a message waiting for a connection says so, and the one behind it waits its turn", async () => {
  const view = await renderComponent(
    <MessageTimeline
      items={[
        userMessage("a", "first", { state: "sending", waiting: "connection" }),
        userMessage("b", "second", { state: "sending", waiting: "earlier" }),
      ]}
    />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Waiting for connection");
    expect(text).toContain("Waiting to send");
    expect(text).not.toContain("Message not sent");
    // The status takes the time row's place: no time or copy until it is sent.
    expect(view.container.querySelector("[data-testid='message-footer-end']")).toBeNull();
    expect(
      view.container.querySelectorAll("[data-testid='message-delivery-waiting']"),
    ).toHaveLength(2);
  } finally {
    await view.unmount();
  }
});

test("the timeline says when its newest messages leave view and come back", async () => {
  const reports: boolean[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[userMessage("a", "first", { state: "sending" })]}
      onNewestInView={(inView) => void reports.push(inView)}
    />,
  );
  const at = (offset: number): Scroll => ({
    nativeEvent: {
      contentOffset: { y: offset },
      contentSize: { height: 2_000 },
      layoutMeasurement: { height: 800 },
    },
  });
  try {
    await newestEndsAt(2_000);
    await act(async () => scrollView!.onScroll(at(1_200)));
    // Scrolled up to older messages, a little more, then back to the newest.
    await act(async () => scrollView!.onScrollBeginDrag());
    await act(async () => scrollView!.onScroll(at(600)));
    await act(async () => scrollView!.onScroll(at(500)));
    await act(async () => scrollView!.onScroll(at(1_190)));
    expect(reports).toEqual([true, false, true]);
  } finally {
    await view.unmount();
  }
});

test("a timeline that fits the screen says its newest messages are in view without scrolling", async () => {
  const reports: boolean[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[userMessage("a", "first", { state: "sending" })]}
      focusSequence={1}
      onNewestInView={(inView) => void reports.push(inView)}
    />,
  );
  try {
    await viewportOf(800);
    await newestEndsAt(300);
    expect(reports).toEqual([true]);
  } finally {
    await view.unmount();
  }
});

test("opened at an older message, the viewport laid out before the content says nothing early", async () => {
  const reports: boolean[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[userMessage("a", "first", { state: "sending" })]}
      // The moment is in older history still loading, so it has not landed.
      focusSequence={1}
      hasOlder
      onLoadOlder={() => undefined}
      onNewestInView={(inView) => void reports.push(inView)}
    />,
  );
  try {
    await viewportOf(800);
    await newestEndsAt(5_000);
    expect(reports).toEqual([false]);
  } finally {
    await view.unmount();
  }
});

test("an answer taller than the screen, read from its start where the timeline keeps it, is in view", async () => {
  const reports: boolean[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[userMessage("a", "first", { state: "sending" })]}
      onNewestInView={(inView) => void reports.push(inView)}
    />,
  );
  try {
    await newestEndsAt(3_000);
    await viewportOf(800);
    // The prompt at the top of the screen, its long answer running below it.
    await act(async () =>
      scrollView!.onScroll({
        nativeEvent: {
          contentOffset: { y: 1_500 },
          contentSize: { height: 3_000 },
          layoutMeasurement: { height: 800 },
        },
      }),
    );
    // Reported after each measurement, so a host notes what it holds then.
    expect(reports).toEqual([true, true]);
  } finally {
    await view.unmount();
  }
});

test("landing on the newest row, taller than the screen, counts as showing the newest", async () => {
  const reports: boolean[] = [];
  const answer = {
    ...userMessage("a", "a long answer", { state: "sending" }),
    sourceEvents: [{ eventId: "event-5", sequence: 5 }],
  } as TimelineItem;
  const view = await renderComponent(
    <MessageTimeline
      items={[answer]}
      focusSequence={5}
      onNewestInView={(inView) => void reports.push(inView)}
    />,
  );
  try {
    await viewportOf(800);
    await newestEndsAt(5_000);
    // Not landed yet: the top of a long chat is not its newest.
    expect(reports).toEqual([false]);
    await act(async () =>
      layoutHandlers.get("timeline-landing-row")!({
        nativeEvent: { layout: { y: 1_200, height: 3_800 } },
      }),
    );
    expect(reports).toEqual([false, true]);
    // Reading down the answer keeps it in view; dragging back above it does not.
    const at = (offset: number): Scroll => ({
      nativeEvent: {
        contentOffset: { y: offset },
        contentSize: { height: 5_000 },
        layoutMeasurement: { height: 800 },
      },
    });
    await act(async () => scrollView!.onScroll(at(2_000)));
    expect(reports.at(-1)).toBe(true);
    await act(async () => scrollView!.onScrollBeginDrag());
    await act(async () => scrollView!.onScroll(at(600)));
    expect(reports.at(-1)).toBe(false);
  } finally {
    await view.unmount();
  }
});

test("a reply rendered but not yet laid out is not reported as shown, even by a scroll", async () => {
  const reports: Array<[boolean, number | null]> = [];
  const timeline = (through: number, items: TimelineItem[]) => (
    <MessageTimeline
      items={items}
      throughSequence={through}
      onNewestInView={(inView, sequence) => void reports.push([inView, sequence])}
    />
  );
  const first = userMessage("a", "first", { state: "sending" });
  const view = await renderComponent(timeline(4, [first]));
  const at = (offset: number, height: number): Scroll => ({
    nativeEvent: {
      contentOffset: { y: offset },
      contentSize: { height },
      layoutMeasurement: { height: 800 },
    },
  });
  try {
    await viewportOf(800);
    await newestEndsAt(2_000);
    // The reader stops following 30 px from the end: the newest is in view.
    await act(async () => scrollView!.onScrollBeginDrag());
    await act(async () => scrollView!.onScroll(at(1_170, 2_000)));
    expect(reports.at(-1)).toEqual([true, 4]);
    // Reply 5 renders below; a scroll sample from the old layout still says 4.
    await view.rerender(timeline(5, [first, userMessage("b", "reply", { state: "sending" })]));
    await act(async () => scrollView!.onScroll(at(1_170, 2_000)));
    expect(reports.at(-1)).toEqual([true, 4]);
    // Laid out, the reply ends below the screen: not in view.
    await newestEndsAt(2_600);
    expect(reports.at(-1)).toEqual([false, 5]);
    expect(reports.some(([inView, sequence]) => inView && sequence === 5)).toBe(false);
  } finally {
    await view.unmount();
  }
});

test("a message that is sending without waiting keeps its usual time row", async () => {
  const view = await renderComponent(
    <MessageTimeline items={[userMessage("a", "first", { state: "sending" })]} />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).not.toContain("Waiting");
    expect(view.container.querySelector("[data-testid='message-delivery-waiting']")).toBeNull();
    // On a phone a message's time row shows once it is tapped.
    const body = [...view.container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("first"),
    )!;
    await act(async () => body.click());
    expect(view.container.querySelector("[data-testid='message-footer-end']")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

test("only a message waiting behind another offers Remove", async () => {
  const pressed: string[] = [];
  const view = await renderComponent(
    <MessageTimeline
      items={[
        userMessage("a", "first", { state: "sending", waiting: "connection" }),
        userMessage("b", "second", {
          state: "sending",
          waiting: "earlier",
          onRemove: () => pressed.push("second"),
        }),
      ]}
    />,
  );
  try {
    const removes = buttons(view.container).filter((each) => each.textContent === "Remove");
    expect(removes).toHaveLength(1);
    await act(async () => removes[0]!.click());
    expect(pressed).toEqual(["second"]);
  } finally {
    await view.unmount();
  }
});

// As the composer offers them: Retry for a send that may go again, Edit for
// one that must change first; Remove for both.
for (const [name, delivery, labels] of [
  ["not confirmed", { error: "Couldn't confirm it was sent." }, ["Retry", "Remove"]],
  ["refused", { error: "Refused", retryable: false }, ["Edit message", "Remove"]],
] as const) {
  test(`a failed message that was ${name} offers ${labels.join(" and ")}`, async () => {
    const pressed: string[] = [];
    const view = await renderComponent(
      <MessageTimeline
        items={[
          userMessage("a", "first", {
            state: "failed",
            error: delivery.error,
            ...(labels.includes("Retry" as never) ? { onRetry: () => pressed.push("Retry") } : {}),
            ...(labels.includes("Edit message" as never)
              ? { onEdit: () => pressed.push("Edit message") }
              : {}),
            onRemove: () => pressed.push("Remove"),
          }),
        ]}
      />,
    );
    try {
      expect(view.container.textContent ?? "").toContain(delivery.error);
      expect(view.container.querySelector("[data-testid='message-footer-end']")).toBeNull();
      const shown = buttons(view.container)
        .map((each) => each.textContent ?? "")
        .filter((label) => ["Edit message", "Retry", "Remove"].includes(label));
      expect(shown).toEqual([...labels]);
      for (const label of labels) {
        const button = buttons(view.container).find((each) => each.textContent === label);
        await act(async () => button!.click());
      }
      expect(pressed).toEqual([...labels]);
    } finally {
      await view.unmount();
    }
  });
}
