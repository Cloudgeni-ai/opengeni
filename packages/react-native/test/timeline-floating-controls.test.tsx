import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  createElement,
  forwardRef,
  useContext,
  useEffect,
  useImperativeHandle,
  type ReactNode,
  type Ref,
} from "react";
import type { SessionEvent } from "@opengeni/sdk";
import Yoga, {
  Align,
  Edge,
  Errata,
  FlexDirection,
  Gutter,
  Justify,
  MeasureMode,
  Overflow,
  PositionType,
  Wrap,
  type Node as YogaNode,
} from "yoga-layout";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * On the phone (10 Dec 2026) the jump-to-latest and back-to-your-message
 * buttons sat centred in a 44-point row of their own under the messages, and
 * the Goal and agents chips took another row on an opaque band above the
 * composer: about two rows of chat lost while scrolling.
 *
 * Now the buttons are small circles stacked at the right edge and the chips
 * sit at the left, both floating over the conversation's bottom edge. The
 * real timeline renders here with host stand-ins that record their kind and
 * flattened style, laid out with Yoga under React Native's classic errata.
 */
type Style = Record<string, unknown>;
function flatten(style: unknown): Style {
  if (typeof style === "function") return flatten(style({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? { ...(style as Style) } : {};
}
type Layout = { nativeEvent: { layout: { y: number; height: number } } };
type HostProps = {
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  style?: unknown;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  testID?: string;
  hitSlop?: number;
  onPress?: () => void;
  onLayout?: (event: Layout) => void;
};
/** The prompt row's layout callback, so a test can place the reader's message. */
let promptLayout: ((event: Layout) => void) | undefined;
/** The floating lane's layout callback, so a test can report its measured height. */
let laneLayout: ((event: Layout) => void) | undefined;
function host(kind: "view" | "text" | "button") {
  return function Host(props: HostProps) {
    const child = props.children as {
      props?: { group?: { kind: string; item?: { kind: string } } };
    } | null;
    if (child?.props?.group?.kind === "item" && child.props.group.item?.kind === "user-message") {
      promptLayout = props.onLayout;
    }
    if (props.testID === "timeline-floating-lane") laneLayout = props.onLayout;
    const children =
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
    return createElement(
      kind === "text" ? "span" : kind === "button" ? "button" : "div",
      {
        "data-kind": kind,
        "data-style": JSON.stringify(flatten(props.style)),
        "data-testid": props.testID,
        "data-hit-slop": props.hitSlop,
        "aria-label": props.accessibilityLabel,
        onClick: props.onPress,
      },
      children as ReactNode,
    );
  };
}
type Scroll = {
  nativeEvent: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  };
};
type ScrollProps = HostProps & {
  contentContainerStyle?: unknown;
  onLayout(event: Layout): void;
  onContentSizeChange(width: number, height: number): void;
  onScrollBeginDrag(): void;
  onScroll(event: Scroll): void;
  onScrollEndDrag(event: Scroll): void;
};
let scrollProps: ScrollProps;
/** Where the timeline scrolled itself to (a revealed card field). */
const scrolledTo: number[] = [];
/** The scroll view's frame in the window, for the card-field reveal. */
const scrollWindow = { top: 0, height: 580 };
/** Keyboard listeners the timeline registered, by event. */
const keyboardListeners = new Map<string, (event: unknown) => void>();
const HostScrollView = forwardRef(function HostScrollView(props: ScrollProps, ref: Ref<unknown>) {
  scrollProps = props;
  useImperativeHandle(ref, () => ({
    scrollTo: (options: { y: number }) => {
      scrolledTo.push(options.y);
    },
    scrollToEnd: () => undefined,
    getNativeScrollRef: () => ({
      measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) =>
        callback(0, scrollWindow.top, 390, scrollWindow.height),
    }),
  }));
  return createElement(
    "div",
    { "data-kind": "scroll", "data-style": JSON.stringify(flatten(props.style)) },
    createElement(
      "div",
      {
        "data-kind": "view",
        "data-testid": "timeline-content",
        "data-style": JSON.stringify(flatten(props.contentContainerStyle)),
      },
      props.children as ReactNode,
    ),
  );
});
mock.module("react-native", () => ({
  View: host("view"),
  Text: host("text"),
  ScrollView: HostScrollView,
  TextInput: host("view"),
  Pressable: host("button"),
  Modal: host("view"),
  KeyboardAvoidingView: host("view"),
  FlatList: host("view"),
  Image: host("view"),
  // UIKit's small spinner is 20pt square.
  ActivityIndicator: (props: HostProps) =>
    createElement(
      host("view"),
      props,
      createElement(host("view"), { style: { width: 20, height: 20 } }),
    ),
  Animated: {
    View: host("view"),
    Text: host("text"),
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
  Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  ActionSheetIOS: { showActionSheetWithOptions: () => {} },
  Alert: { alert: () => {} },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  Linking: { openURL: async () => {} },
  Share: { share: async () => ({}) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    isReduceTransparencyEnabled: async () => false,
    isScreenReaderEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: {
    isVisible: () => false,
    metrics: () => undefined,
    addListener: (name: string, listener: (event: unknown) => void) => {
      keyboardListeners.set(name, listener);
      return { remove: () => keyboardListeners.delete(name) };
    },
    dismiss: () => {},
  },
  NativeModules: {},
  StatusBar: { currentHeight: 0 },
  TurboModuleRegistry: { get: () => null },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Platform: {
    OS: "ios",
    constants: { reactNativeVersion: { major: 0, minor: 86 } },
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
// Connection marks draw SVG logos through react-native-svg's CSS-aware renderer.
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
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: host("view"), Text: host("text"), ScrollView: HostScrollView },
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
  useAnimatedKeyboard: () => ({ state: { value: 4 }, height: { value: 0 } }),
  useAnimatedStyle: (getStyle: () => unknown) => getStyle(),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
mock.module("react-native-webview", () => ({ WebView: host("view") }));
mock.module("expo-glass-effect", () => ({
  GlassView: host("view"),
  isLiquidGlassAvailable: () => true,
}));
mock.module("expo-file-system", () => ({ Directory: Object, File: Object, Paths: {} }));

registerDom();

const { MessageTimeline, FLOATING_LANE_PX, FLOATING_CHIPS_GAP_PX } =
  await import("../src/timeline/message-timeline");
const { SIGNAL_SHADOW_ROOM_PX: CHIP_ROOM } = await import("../src/timeline/session-signals");
/** The lane sits this far above the composer, so its chips end 8pt above it. */
const LANE_LIFT = FLOATING_CHIPS_GAP_PX - CHIP_ROOM;
const { InlineInputFocusContext } = await import("../src/timeline/inline-input-focus");

// ---------------------------------------------------------------- layout ---

function applyStyle(node: YogaNode, style: Style) {
  const size = (value: unknown) => value as number | `${number}%` | undefined;
  if (style.width !== undefined) node.setWidth(size(style.width));
  if (style.height !== undefined) node.setHeight(size(style.height));
  if (style.minWidth !== undefined) node.setMinWidth(size(style.minWidth));
  if (style.minHeight !== undefined) node.setMinHeight(size(style.minHeight));
  if (style.maxWidth !== undefined) node.setMaxWidth(size(style.maxWidth));
  if (style.maxHeight !== undefined) node.setMaxHeight(size(style.maxHeight));
  if (typeof style.flex === "number") node.setFlex(style.flex);
  if (typeof style.flexGrow === "number") node.setFlexGrow(style.flexGrow);
  if (typeof style.flexShrink === "number") node.setFlexShrink(style.flexShrink);
  if (style.flexWrap === "wrap") node.setFlexWrap(Wrap.Wrap);
  if (style.flexDirection === "row") node.setFlexDirection(FlexDirection.Row);
  const align = (value: unknown) =>
    ({
      "flex-start": Align.FlexStart,
      "flex-end": Align.FlexEnd,
      center: Align.Center,
      stretch: Align.Stretch,
    })[value as string];
  if (align(style.alignItems) !== undefined) node.setAlignItems(align(style.alignItems)!);
  if (align(style.alignSelf) !== undefined) node.setAlignSelf(align(style.alignSelf)!);
  const justify = (
    {
      "flex-start": Justify.FlexStart,
      "flex-end": Justify.FlexEnd,
      center: Justify.Center,
      "space-between": Justify.SpaceBetween,
    } as Record<string, Justify>
  )[style.justifyContent as string];
  if (justify !== undefined) node.setJustifyContent(justify);
  if (typeof style.gap === "number") node.setGap(Gutter.All, style.gap);
  for (const name of ["padding", "margin"] as const) {
    const set = (edge: Edge, value: unknown) => {
      if (typeof value !== "number") return;
      if (name === "padding") node.setPadding(edge, value);
      else node.setMargin(edge, value);
    };
    set(Edge.All, style[name]);
    set(Edge.Horizontal, style[`${name}Horizontal`]);
    set(Edge.Vertical, style[`${name}Vertical`]);
    set(Edge.Top, style[`${name}Top`]);
    set(Edge.Bottom, style[`${name}Bottom`]);
    set(Edge.Left, style[`${name}Left`]);
    set(Edge.Right, style[`${name}Right`]);
  }
  if (typeof style.borderWidth === "number") node.setBorder(Edge.All, style.borderWidth);
  if (style.display === "none") node.setDisplay(1);
  if (style.position === "absolute") node.setPositionType(PositionType.Absolute);
  for (const [key, edge] of [
    ["top", Edge.Top],
    ["bottom", Edge.Bottom],
    ["left", Edge.Left],
    ["right", Edge.Right],
  ] as const) {
    if (style[key] !== undefined) node.setPosition(edge, size(style[key]));
  }
}

function measureText(element: Element, style: Style) {
  const fontSize = typeof style.fontSize === "number" ? style.fontSize : 14;
  const lineHeight = typeof style.lineHeight === "number" ? style.lineHeight : fontSize * 1.3;
  const textWidth = (element.textContent ?? "").length * fontSize * 0.55;
  return (width: number, widthMode: MeasureMode) => {
    if (widthMode === MeasureMode.Undefined || textWidth <= width) {
      return { width: textWidth, height: textWidth > 0 ? lineHeight : 0 };
    }
    return { width, height: Math.ceil(textWidth / Math.max(1, width)) * lineHeight };
  };
}

type Box = { top: number; bottom: number; left: number; right: number; height: number };
function layOutTree(root: Element, width: number, height: number): Map<Element, Box> {
  const config = Yoga.Config.create();
  config.setErrata(Errata.Classic);
  const laid: { node: YogaNode; element: Element; parent: number }[] = [];
  const build = (element: Element, parent: number): YogaNode => {
    const node = Yoga.Node.create(config);
    const kind = element.getAttribute("data-kind");
    const style = JSON.parse(element.getAttribute("data-style") ?? "{}") as Style;
    applyStyle(node, style);
    const index = laid.push({ node, element, parent }) - 1;
    if (kind === "scroll") node.setOverflow(Overflow.Scroll);
    if (kind === "text") {
      node.setMeasureFunc(measureText(element, style));
      return node;
    }
    for (const child of element.children) {
      node.insertChild(build(child, index), node.getChildCount());
    }
    return node;
  };
  const yogaRoot = build(root, -1);
  yogaRoot.calculateLayout(width, height);
  const boxes = new Map<Element, Box>();
  const offsets: { top: number; left: number }[] = [];
  for (const { node, element, parent } of laid) {
    const top = (parent >= 0 ? offsets[parent]!.top : 0) + node.getComputedTop();
    const left = (parent >= 0 ? offsets[parent]!.left : 0) + node.getComputedLeft();
    offsets.push({ top, left });
    boxes.set(element, {
      top,
      left,
      bottom: top + node.getComputedHeight(),
      right: left + node.getComputedWidth(),
      height: node.getComputedHeight(),
    });
  }
  yogaRoot.freeRecursive();
  config.free();
  return boxes;
}

// ------------------------------------------------------------ the screen ---

const SCREEN = { width: 390, height: 700 };
/** The floating composer's occupied height under the conversation. */
const COMPOSER = 120;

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
  return [
    event("user.message", { text: "Summarize the benchmark run." }, null),
    event("turn.started", {}),
    event("agent.message.completed", { messageId: "m1", text: "The machine is stopped." }),
    event("turn.completed", {}),
  ];
}
const Chips = (props: { height?: number | undefined }) =>
  createElement(host("button"), {
    accessibilityLabel: "Goal, active",
    style: { minHeight: props.height ?? 30, width: 90 },
  });

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

/**
 * The timeline in a phone-sized room, with the reader scrolled mid-way when
 * `reading`: by default past their own message (both buttons), or at `offset`.
 */
async function render(options: {
  chips: boolean;
  reading: boolean;
  offset?: number;
  /** A taller leading control, as at the largest text sizes. */
  chipHeight?: number;
  trailing?: ReactNode;
  events?: SessionEvent[];
  loadingOlder?: boolean;
}) {
  promptLayout = undefined;
  laneLayout = undefined;
  scrolledTo.length = 0;
  const View = host("view");
  const tree = (events: SessionEvent[]) =>
    createElement(
      View,
      { style: { width: SCREEN.width, height: SCREEN.height } },
      createElement(MessageTimeline, {
        events,
        contentInsetBottom: COMPOSER + 20,
        overlayInsetBottom: COMPOSER,
        floatingLeading: options.chips
          ? createElement(Chips, { height: options.chipHeight })
          : null,
        trailing: options.trailing,
        ...(options.loadingOlder === undefined
          ? null
          : { hasOlder: true, loadingOlder: options.loadingOlder }),
      }),
    );
  const rendered = await renderComponent(tree(options.events ?? conversation()));
  unmount = rendered.unmount;
  await flush();
  if (options.reading) {
    // The reader scrolls up into a long conversation: their message is above
    // the screen and the latest is far below, so both jump buttons apply.
    const reading: Scroll = {
      nativeEvent: {
        contentOffset: { y: options.offset ?? 1000 },
        contentSize: { height: 3000 },
        layoutMeasurement: { height: 500 },
      },
    };
    await act(async () => {
      scrollProps.onLayout({ nativeEvent: { layout: { y: 0, height: 500 } } });
      promptLayout?.({ nativeEvent: { layout: { y: 36, height: 100 } } });
      scrollProps.onContentSizeChange(SCREEN.width, 3000);
      scrollProps.onScrollBeginDrag();
      scrollProps.onScroll(reading);
      scrollProps.onScrollEndDrag(reading);
    });
  }
  const root = rendered.container.firstElementChild!;
  let boxes = layOutTree(root, SCREEN.width, SCREEN.height);
  const laneElement = rendered.container.querySelector('[data-testid="timeline-floating-lane"]');
  if (laneElement && laneLayout) {
    // React Native reports the lane's laid-out height, as on a device.
    const measured = boxes.get(laneElement)!;
    await act(async () => {
      laneLayout!({ nativeEvent: { layout: { y: measured.top, height: measured.height } } });
    });
    boxes = layOutTree(root, SCREEN.width, SCREEN.height);
  }
  const box = (element: Element | null | undefined) => {
    const found = element ? boxes.get(element) : undefined;
    if (!found) throw new Error("element was not laid out");
    return found;
  };
  const query = (selector: string) => rendered.container.querySelector(selector);
  const content = query('[data-testid="timeline-content"]');
  const button = (label: string) => query(`[data-kind="button"][aria-label="${label}"]`);
  return {
    container: rendered.container,
    /** Show another event window, laid out `contentHeight` tall. */
    show: async (events: SessionEvent[], contentHeight: number, promptTop: number) => {
      await rendered.rerender(tree(events));
      await act(async () => {
        promptLayout?.({ nativeEvent: { layout: { y: promptTop, height: 100 } } });
        scrollProps.onContentSizeChange(SCREEN.width, contentHeight);
      });
    },
    scroll: box(query('[data-kind="scroll"]')),
    contentPadding: JSON.parse(content!.getAttribute("data-style")!).paddingBottom as number,
    lane: options.chips ? box(query('[data-testid="timeline-floating-lane"]')) : null,
    chip: options.chips ? box(button("Goal, active")) : null,
    button,
    box,
  };
}

describe("phone chat: floating controls", () => {
  test("the chips and jump buttons reserve no row: the messages run down to the composer", async () => {
    const screen = await render({ chips: true, reading: true });
    // The reading viewport ends where the composer begins, not a row above it.
    expect(screen.scroll.bottom).toBe(SCREEN.height - COMPOSER);
    expect(screen.container.querySelector('[data-testid="timeline-nav-lane"]')).toBeNull();
    // The chips' lane floats over the viewport's bottom edge, inside it.
    expect(screen.lane!.bottom).toBe(screen.scroll.bottom - LANE_LIFT);
    expect(screen.lane!.height).toBe(FLOATING_LANE_PX);
    expect(screen.chip!.left).toBeLessThan(24);
    expect(screen.chip!.top).toBeGreaterThanOrEqual(screen.lane!.top);
    expect(screen.chip!.bottom).toBeLessThanOrEqual(screen.lane!.bottom);
    // 8pt above the composer, as when they were a row in it: never higher.
    expect(FLOATING_CHIPS_GAP_PX).toBe(8);
    expect(screen.chip!.bottom).toBe(SCREEN.height - COMPOSER - FLOATING_CHIPS_GAP_PX);
  });

  test("the jump buttons are small circles stacked at the right edge, ↑ above ↓", async () => {
    const screen = await render({ chips: true, reading: true });
    const up = screen.box(screen.button("Back to your message"));
    const down = screen.box(screen.button("Jump to latest"));
    for (const control of [up, down]) {
      expect(control.right - control.left).toBe(32);
      expect(control.height).toBe(32);
      expect(control.right).toBe(SCREEN.width - 12);
    }
    // One column: the same x, ↑ directly above ↓.
    expect(up.left).toBe(down.left);
    expect(up.bottom).toBeLessThan(down.top);
    // Each is a whole 44pt target, and the two targets never overlap.
    for (const label of ["Back to your message", "Jump to latest"]) {
      const slop = Number(screen.button(label)!.getAttribute("data-hit-slop"));
      expect(32 + slop * 2).toBeGreaterThanOrEqual(44);
    }
    const slop = Number(screen.button("Jump to latest")!.getAttribute("data-hit-slop"));
    expect(up.bottom + slop).toBeLessThanOrEqual(down.top - slop);
    // ↓ sits level with the chips, over the conversation, above the composer.
    expect((down.top + down.bottom) / 2).toBe((screen.lane!.top + screen.lane!.bottom) / 2);
    expect(down.bottom).toBeLessThanOrEqual(SCREEN.height - COMPOSER);
    expect(up.top).toBeGreaterThanOrEqual(screen.scroll.top);
    // The chips never run under the ↓ button.
    expect(screen.chip!.right).toBeLessThanOrEqual(down.left);
  });

  test("the list's bottom inset clears the floating lane and never changes with the chips", async () => {
    const withChips = await render({ chips: true, reading: false });
    const padding = withChips.contentPadding;
    // At the bottom, the last row ends above the lane (and the composer gap).
    const lastRowBottom = withChips.scroll.bottom - padding;
    expect(lastRowBottom).toBeLessThanOrEqual(withChips.lane!.top);
    expect(padding).toBe(20 + FLOATING_LANE_PX + LANE_LIFT);
    await unmount?.();
    unmount = null;
    // Chips appearing or leaving never moves the conversation.
    const without = await render({ chips: false, reading: false });
    expect(without.contentPadding).toBe(padding);
    expect(without.scroll.bottom).toBe(withChips.scroll.bottom);
  });

  test("a taller lane (larger text) still clears the last row", async () => {
    const screen = await render({ chips: true, reading: false, chipHeight: 72 });
    expect(screen.lane!.height).toBeGreaterThan(FLOATING_LANE_PX);
    expect(screen.contentPadding).toBe(20 + screen.lane!.height + LANE_LIFT);
    expect(screen.scroll.bottom - screen.contentPadding).toBeLessThanOrEqual(screen.lane!.top);
    // The tall chips leave (the lane renders nothing): the room stays.
    await act(async () => {
      laneLayout!({ nativeEvent: { layout: { y: 0, height: FLOATING_LANE_PX } } });
    });
    const content = screen.container.querySelector('[data-testid="timeline-content"]')!;
    expect(JSON.parse(content.getAttribute("data-style")!).paddingBottom).toBe(
      screen.contentPadding,
    );
  });

  test("a focused card field is revealed again when the lane grows", async () => {
    // A card field just above the 44pt lane, with the keyboard below the
    // conversation (the room is already lifted above it).
    const field = {
      measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) =>
        callback(16, 480, 300, 40),
    };
    function FocusedField() {
      const focus = useContext(InlineInputFocusContext);
      useEffect(() => focus?.focused(field), [focus]);
      return null;
    }
    await render({ chips: true, reading: false, trailing: createElement(FocusedField) });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 120));
    await act(async () => {
      keyboardListeners.get("keyboardDidShow")?.({ endCoordinates: { screenY: 700, height: 300 } });
      await wait();
    });
    // The field ends at 520, above the lane's 45pt (580 - 45 - 12 = 523).
    expect(scrolledTo).toEqual([]);
    // The chips grow to 72pt: the field would sit under them, so it scrolls up.
    await act(async () => {
      laneLayout!({ nativeEvent: { layout: { y: 0, height: 72 } } });
    });
    // The reveal measures once the new room is laid out.
    await act(wait);
    expect(scrolledTo).toEqual([520 - (580 - 72 - LANE_LIFT - 12)]);
  });

  test("the keyboard and a growing lane together reveal the field once", async () => {
    const field = {
      measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) =>
        callback(16, 480, 300, 40),
    };
    function FocusedField() {
      const focus = useContext(InlineInputFocusContext);
      useEffect(() => focus?.focused(field), [focus]);
      return null;
    }
    await render({ chips: true, reading: false, trailing: createElement(FocusedField) });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 120));
    await act(wait);
    expect(scrolledTo).toEqual([]);
    // Both arrive together: one measurement, one scroll.
    await act(async () => {
      keyboardListeners.get("keyboardDidShow")?.({ endCoordinates: { screenY: 700, height: 300 } });
      laneLayout!({ nativeEvent: { layout: { y: 0, height: 72 } } });
    });
    await act(wait);
    expect(scrolledTo).toEqual([520 - (580 - 72 - LANE_LIFT - 12)]);
  });

  test("a field focused under an already tall lane, with no software keyboard, is revealed", async () => {
    const field = {
      measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) =>
        callback(16, 480, 300, 40),
    };
    let focus: { focused(node: typeof field): void } | null = null;
    function Field() {
      focus = useContext(InlineInputFocusContext);
      return null;
    }
    // The lane is measured at 72pt before the field is focused.
    await render({ chips: true, reading: false, chipHeight: 72, trailing: createElement(Field) });
    await act(async () => {
      focus!.focused(field);
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 450)));
    expect(scrolledTo).toEqual([520 - (580 - 72 - LANE_LIFT - 12)]);
  });

  test("the lane growing while the keyboard is on its way never cuts its wait short", async () => {
    const field = {
      measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) =>
        callback(16, 480, 300, 40),
    };
    let focus: { focused(node: typeof field): void } | null = null;
    function Field() {
      focus = useContext(InlineInputFocusContext);
      return null;
    }
    await render({ chips: true, reading: false, trailing: createElement(Field) });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Focus: the reveal waits for a keyboard. The chips grow meanwhile, and
    // the keyboard shows 120ms in, over the field's bottom (screenY 440).
    await act(async () => {
      focus!.focused(field);
    });
    await act(async () => {
      laneLayout!({ nativeEvent: { layout: { y: 0, height: 72 } } });
    });
    await act(() => wait(120));
    await act(async () => {
      keyboardListeners.get("keyboardDidShow")?.({ endCoordinates: { screenY: 440, height: 404 } });
    });
    await act(() => wait(450));
    // One scroll, above the keyboard: 520 - (440 - 12).
    expect(scrolledTo).toEqual([520 - (440 - 12)]);
  });

  test("at the bottom no jump button shows; the chips stay", async () => {
    const screen = await render({ chips: true, reading: false });
    expect(screen.button("Jump to latest")).toBeNull();
    expect(screen.button("Back to your message")).toBeNull();
    expect(screen.chip).not.toBeNull();
  });

  test("↓ stays put when ↑ comes or goes", async () => {
    // Layout animations move a button within its column, so the column must
    // keep its frame and ↓ its place in it; a column sized to its buttons
    // shifted by a whole slot and ↓ jumped over the composer and back.
    const frames = (screen: Awaited<ReturnType<typeof render>>) => {
      const column = screen.box(
        screen.container.querySelector('[data-testid="timeline-nav"]') as Element,
      );
      const down = screen.box(screen.button("Jump to latest"));
      return { column, downInColumn: down.top - column.top };
    };
    const both = await render({ chips: true, reading: true });
    expect(both.button("Back to your message")).not.toBeNull();
    const withUp = frames(both);
    await unmount?.();
    unmount = null;
    // Their own message is in view, so only ↓ applies.
    const downOnly = await render({ chips: true, reading: true, offset: 0 });
    expect(downOnly.button("Back to your message")).toBeNull();
    const alone = frames(downOnly);
    expect(alone.column).toEqual(withUp.column);
    expect(alone.downInColumn).toBe(withUp.downInColumn);
  });

  test("each chip is a whole 44pt target inside its scrolling row", async () => {
    const { SIGNAL_SHADOW_ROOM_PX, signalChipStyle } =
      await import("../src/timeline/session-signals");
    const { createNativeTimelineTheme } = await import("../src/timeline/theme");
    const chip = signalChipStyle(createNativeTimelineTheme("light"), false);
    // The row clips touches to its bounds, so its room around the chip is
    // what makes the target whole, and the floating lane still holds it.
    expect(chip.minHeight + 2 * SIGNAL_SHADOW_ROOM_PX).toBeGreaterThanOrEqual(44);
    expect(chip.minHeight + 2 * SIGNAL_SHADOW_ROOM_PX).toBeLessThanOrEqual(FLOATING_LANE_PX);
  });
});

describe("phone chat: a new window of history", () => {
  const exchange = (turn: string, prompt: string, answer: string) => [
    event("user.message", { text: prompt }, null),
    event("turn.started", {}, turn),
    event("agent.message.completed", { messageId: `m-${turn}`, text: answer }, turn),
    event("turn.completed", {}, turn),
  ];

  test("a window with nothing of the old one left opens at the latest message", async () => {
    // Reading back mid-way when the app went to the background; the return
    // replaced everything that was loaded with the newest messages.
    const screen = await render({ chips: false, reading: true });
    const newest = exchange("turn-9", "What changed since?", "Two fixes landed.");
    await screen.show(newest, 2000, 1600);
    expect(scrolledTo.length).toBeGreaterThan(0);
    // The latest question is on screen, near the top of the 500pt viewport.
    expect(scrolledTo.at(-1)!).toBeGreaterThan(1600 - 500);
    expect(scrolledTo.at(-1)!).toBeLessThanOrEqual(1600);
  });

  test("older messages arriving above, or old ones leaving, keep the reader's place", async () => {
    sequence = 0;
    const [first, second, third] = [
      exchange("turn-1", "One", "First."),
      exchange("turn-2", "Two", "Second."),
      exchange("turn-3", "Three", "Third."),
    ];
    const screen = await render({
      chips: false,
      reading: true,
      events: [...second!, ...third!],
    });
    scrolledTo.length = 0;
    // 400pt of older rows: the offset moves with them and nothing else.
    await screen.show([...first!, ...second!, ...third!], 3400, 3000);
    expect(scrolledTo).toEqual([1400]);
    // The oldest rows leave: the timeline doesn't jump to the latest.
    scrolledTo.length = 0;
    await screen.show([...third!], 2600, 2200);
    expect(scrolledTo).toEqual([]);
  });

  test("loading older messages never moves the ones being read", async () => {
    const promptTop = async (loadingOlder: boolean) => {
      const screen = await render({ chips: false, reading: false, loadingOlder });
      const spinner = screen.container.querySelector('[aria-label="Loading earlier messages"]');
      expect(spinner !== null).toBe(loadingOlder);
      const prompt = [...screen.container.querySelectorAll('[data-kind="text"]')].find(
        (text) => text.textContent === "Summarize the benchmark run.",
      );
      const { top } = screen.box(prompt);
      await unmount?.();
      unmount = null;
      return top;
    };
    expect(await promptTop(true)).toBe(await promptTop(false));
  });
});
