import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement, useLayoutEffect, type ReactNode } from "react";
import Yoga, {
  Align,
  Edge,
  FlexDirection,
  Gutter,
  Justify,
  MeasureMode,
  Overflow,
  PositionType,
  Wrap,
  type Node as YogaNode,
} from "yoga-layout";
import type { ToolActionReview } from "@opengeni/sdk";
import type { PendingApproval } from "@opengeni/react/session";
import { actRun, flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A five-row approval card (29 Nov 2026) scrolled its rows inside a frame
 * capped by a share of the window height, while the chat above it was empty.
 * The card must be as tall as its review, and scroll only when it would not
 * fit the room between the chat header and the composer (keyboard included),
 * with its title and buttons in view.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins that record their kind and flattened style. The rendered tree is
 * then laid out with Yoga, the engine React Native uses, on a tall and a small
 * phone screen.
 */
type Style = Record<string, unknown>;
type StyleInput = Style | null | undefined | false | StyleInput[];
function flatten(style: unknown): Style {
  if (typeof style === "function") return flatten(style({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? { ...(style as Style) } : {};
}
type HostProps = {
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  style?: StyleInput | ((state: { pressed: boolean }) => StyleInput);
  contentContainerStyle?: StyleInput;
  accessibilityLabel?: string;
  numberOfLines?: number;
  maxFontSizeMultiplier?: number;
  testID?: string;
  onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
  onContentSizeChange?: (width: number, height: number) => void;
  onScroll?: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
};
/** The review's room, whose measured height decides its cues. */
let reviewRoom: HostProps | undefined;
function host(kind: "view" | "text" | "button") {
  return function Host(props: HostProps) {
    if (props.testID === "og-review-room") reviewRoom = props;
    return createElement(
      kind === "text" ? "span" : "div",
      {
        "data-kind": kind,
        "data-style": JSON.stringify(flatten(props.style)),
        "data-lines": props.numberOfLines,
        "data-max-scale": props.maxFontSizeMultiplier,
        "aria-label": props.accessibilityLabel,
        "data-testid": props.testID,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  };
}
/** A scroll view is a frame that clips, around a content container. */
let reviewScroll: HostProps | undefined;
function HostScrollView(props: HostProps) {
  useLayoutEffect(() => {
    reviewScroll = props;
  });
  return createElement(
    "div",
    { "data-kind": "scroll", "data-style": JSON.stringify(flatten(props.style)) },
    createElement(
      "div",
      { "data-kind": "view", "data-style": JSON.stringify(flatten(props.contentContainerStyle)) },
      props.children as ReactNode,
    ),
  );
}
function HostTextInput(props: HostProps) {
  return createElement("div", {
    "data-kind": "input",
    "data-style": JSON.stringify(flatten(props.style)),
  });
}
let keyboardHeight = 0;
let windowHeight = 852;
let fontScale = 1;
mock.module("react-native", () => ({
  View: host("view"),
  Text: host("text"),
  ScrollView: HostScrollView,
  TextInput: HostTextInput,
  Pressable: host("button"),
  Modal: host("view"),
  KeyboardAvoidingView: host("view"),
  FlatList: host("view"),
  Image: host("view"),
  ActivityIndicator: () => null,
  Animated: {
    View: host("view"),
    Value: function AnimatedValue() {},
    timing: () => ({ start: () => {} }),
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
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: {
    metrics: () => undefined,
    addListener: () => ({ remove: () => {} }),
  },
  NativeModules: {},
  StatusBar: { currentHeight: 0 },
  TurboModuleRegistry: { get: () => null },
  useWindowDimensions: () => ({ width: 393, height: windowHeight, fontScale }),
  Platform: {
    OS: "ios",
    constants: { reactNativeVersion: { major: 0, minor: 86 } },
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("expo-glass-effect", () => ({
  GlassView: host("view"),
  isLiquidGlassAvailable: () => false,
}));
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
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: keyboardHeight } }),
  useAnimatedStyle: (getStyle: () => unknown) => getStyle(),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { ApprovalStrip } = await import("../src/timeline/decisions");
const { ComposerPill, SessionComposer } = await import("../src/timeline/composer");

// ---------------------------------------------------------------- layout ---

function edges(node: YogaNode, style: Style, name: "padding" | "margin") {
  const set = (edge: Edge, value: unknown) => {
    if (typeof value !== "number" && typeof value !== "string") return;
    if (name === "padding") node.setPadding(edge, value as number);
    else node.setMargin(edge, value as number);
  };
  set(Edge.All, style[name]);
  set(Edge.Horizontal, style[`${name}Horizontal`]);
  set(Edge.Vertical, style[`${name}Vertical`]);
  set(Edge.Top, style[`${name}Top`]);
  set(Edge.Bottom, style[`${name}Bottom`]);
  set(Edge.Left, style[`${name}Left`]);
  set(Edge.Right, style[`${name}Right`]);
}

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
  if (style.flexBasis !== undefined) node.setFlexBasis(size(style.flexBasis));
  if (style.flexWrap === "wrap") node.setFlexWrap(Wrap.Wrap);
  if (style.flexDirection === "row") node.setFlexDirection(FlexDirection.Row);
  if (style.flexDirection === "row-reverse") node.setFlexDirection(FlexDirection.RowReverse);
  const align = (value: unknown) =>
    ({
      "flex-start": Align.FlexStart,
      "flex-end": Align.FlexEnd,
      center: Align.Center,
      stretch: Align.Stretch,
      baseline: Align.Baseline,
    })[value as string];
  if (align(style.alignItems) !== undefined) node.setAlignItems(align(style.alignItems)!);
  if (align(style.alignSelf) !== undefined) node.setAlignSelf(align(style.alignSelf)!);
  const justify = (
    {
      "flex-start": Justify.FlexStart,
      "flex-end": Justify.FlexEnd,
      center: Justify.Center,
      "space-between": Justify.SpaceBetween,
      "space-around": Justify.SpaceAround,
      "space-evenly": Justify.SpaceEvenly,
    } as Record<string, Justify>
  )[style.justifyContent as string];
  if (justify !== undefined) node.setJustifyContent(justify);
  if (typeof style.gap === "number") node.setGap(Gutter.All, style.gap);
  if (typeof style.rowGap === "number") node.setGap(Gutter.Row, style.rowGap);
  if (typeof style.columnGap === "number") node.setGap(Gutter.Column, style.columnGap);
  edges(node, style, "padding");
  edges(node, style, "margin");
  if (typeof style.borderWidth === "number") node.setBorder(Edge.All, style.borderWidth);
  if (style.position === "absolute") node.setPositionType(PositionType.Absolute);
  for (const [key, edge] of [
    ["top", Edge.Top],
    ["bottom", Edge.Bottom],
    ["left", Edge.Left],
    ["right", Edge.Right],
  ] as const) {
    if (style[key] !== undefined) node.setPosition(edge, size(style[key]));
  }
  if (style.overflow === "hidden") node.setOverflow(Overflow.Hidden);
}

/**
 * Text wraps at about half its font size per character, in whole lines. Its
 * size and line height grow with the system text size, up to the text's own
 * `maxFontSizeMultiplier`, as on iOS.
 */
function measureText(element: Element, style: Style) {
  const cap = Number(element.getAttribute("data-max-scale"));
  const scale = cap >= 1 ? Math.min(fontScale, cap) : fontScale;
  const fontSize = (typeof style.fontSize === "number" ? style.fontSize : 14) * scale;
  const lineHeight =
    typeof style.lineHeight === "number" ? style.lineHeight * scale : fontSize * 1.3;
  const maxLines = Number(element.getAttribute("data-lines")) || Infinity;
  const textWidth = (element.textContent ?? "").length * fontSize * 0.55;
  return (width: number, widthMode: MeasureMode) => {
    if (widthMode === MeasureMode.Undefined || textWidth <= width) {
      return { width: textWidth, height: textWidth > 0 ? lineHeight : 0 };
    }
    const lines = Math.min(maxLines, Math.ceil(textWidth / Math.max(1, width)));
    return { width, height: lines * lineHeight };
  };
}

type Laid = { node: YogaNode; element: Element; parent: number };
function build(element: Element, laid: Laid[], parent = -1): YogaNode {
  const node = Yoga.Node.create();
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
    node.insertChild(build(child, laid, index), node.getChildCount());
  }
  return node;
}

type Box = { top: number; bottom: number; height: number };
class Layout {
  private readonly boxes = new Map<Element, Box>();
  constructor(root: Element, width: number, height: number) {
    const laid: Laid[] = [];
    const yogaRoot = build(root, laid);
    yogaRoot.calculateLayout(width, height);
    // Parents come before their children, so their offsets are known.
    const offsets: number[] = [];
    for (const { node, element, parent } of laid) {
      const top = (parent >= 0 ? offsets[parent]! : 0) + node.getComputedTop();
      offsets.push(top);
      const nodeHeight = node.getComputedHeight();
      this.boxes.set(element, { top, bottom: top + nodeHeight, height: nodeHeight });
    }
    yogaRoot.freeRecursive();
  }
  box(element: Element | null | undefined): Box {
    const found = element ? this.boxes.get(element) : undefined;
    if (!found) throw new Error("element was not laid out");
    return found;
  }
}

// ------------------------------------------------------------- the screen ---

const HEADER = 100;
const screens = {
  // A tall phone (393×852 points) and a small one (375×667).
  tall: { width: 393, height: 852 },
  small: { width: 375, height: 667 },
};

function approval(id: string): PendingApproval {
  return {
    id,
    name: "mail__send_message",
    arguments: { to: "someone@example.test" },
    display: { toolName: "send_message", title: "Send Message" },
  } as PendingApproval;
}

function review(id: string, rows: number, preview = "A short value"): ToolActionReview {
  return {
    version: 1,
    id,
    actionDigest: "",
    revision: "host",
    status: "pending",
    title: "Send this message?",
    consequence: "The message is sent from your account.",
    effects: [],
    fields: Array.from({ length: rows }, (_, index) => ({
      path: `/field${index}`,
      label: `Field ${index + 1}`,
      preview,
      truncated: false,
    })),
    moreFields: 0,
    reason: "",
    createdAt: "",
    updatedAt: "",
    approveLabel: "Send",
    availableActions: ["approve", "reject"],
    detailsAvailable: false,
  };
}

const View = (props: { style: Style; children?: ReactNode }) => createElement(host("view"), props);

/** The session screen: header, then the conversation with its floating composer. */
function sessionScreen(size: { width: number; height: number }, approvals: PendingApproval[]) {
  return createElement(
    View,
    { style: { width: size.width, height: size.height } },
    createElement(View, { style: { height: HEADER } }),
    createElement(
      View,
      { style: { flex: 1 } },
      createElement(View, { style: { flex: 1 } }),
      createElement(SessionComposer, {
        value: "",
        onChangeText: () => {},
        onSend: () => {},
        canSend: false,
        floating: true,
        bottomInset: 34,
        ...composerOptions,
        above: createElement(ApprovalStrip, {
          approvals,
          onDecide: async () => {},
          loadReview: async (entry: PendingApproval) =>
            reviews.get(entry.id) ?? review(entry.id, 5),
        }),
      }),
    ),
  );
}

const modelOptions = { options: createElement(host("text"), null, "Model") as ReactNode };
let composerOptions: { options: ReactNode; optionsPending?: boolean } = modelOptions;
const reviews = new Map<string, ToolActionReview>();
let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  reviews.clear();
  keyboardHeight = 0;
  fontScale = 1;
  reviewScroll = undefined;
  composerOptions = modelOptions;
});

async function layOut(
  size: { width: number; height: number },
  approvals: PendingApproval[],
  keyboard = 0,
) {
  keyboardHeight = keyboard;
  windowHeight = size.height;
  const rendered = await renderComponent(sessionScreen(size, approvals));
  unmount = rendered.unmount;
  await flush();
  const container = rendered.container;
  const root = container.firstElementChild!;
  const layout = new Layout(root, size.width, size.height);
  const region = root.children[1]!;
  const dock = region.children[1]!.firstElementChild!;
  const cards = approvals.map((entry) => {
    const card = container.querySelector(
      `[aria-label="${reviews.get(entry.id)?.title ?? "Send this message?"}"]`,
    );
    return card;
  });
  const [card] = cards;
  const titleText = reviews.get(approvals[0]!.id)?.title ?? "Send this message?";
  const body = card?.querySelector('[data-kind="scroll"]');
  const buttons = [...(card?.querySelectorAll('[data-kind="button"]') ?? [])].filter((button) =>
    ["Send", "Decline"].includes(button.textContent?.trim() ?? ""),
  );
  const title = [...(card?.querySelectorAll('[data-kind="text"]') ?? [])].find(
    (text) => text.textContent === titleText,
  );
  const surface = dock.lastElementChild!;
  return {
    layout,
    text: container.textContent ?? "",
    titleElement: title,
    bodyElement: body,
    container,
    region: layout.box(region),
    dock: layout.box(dock),
    surface: layout.box(surface),
    card: layout.box(card),
    title: layout.box(title),
    buttons: buttons.map((button) => layout.box(button)),
    body: layout.box(body),
    bodyContent: layout.box(body?.firstElementChild),
    keyboardTop: size.height - keyboard,
  };
}

function expectPinned(screen: Awaited<ReturnType<typeof layOut>>) {
  // The title sits below the chat header and both buttons above the composer
  // and the keyboard.
  expect(screen.title.top).toBeGreaterThanOrEqual(HEADER);
  expect(screen.buttons).toHaveLength(2);
  for (const button of screen.buttons) {
    expect(button.height).toBeGreaterThan(0);
    expect(button.bottom).toBeLessThanOrEqual(screen.surface.top);
    expect(button.bottom).toBeLessThanOrEqual(screen.keyboardTop);
  }
  expect(screen.card.top).toBeGreaterThanOrEqual(screen.region.top);
  expect(screen.dock.height).toBeLessThanOrEqual(screen.region.height + 0.5);
}

describe("approval strip layout", () => {
  test("on a tall phone a five-row card shows every row without scrolling", async () => {
    const screen = await layOut(screens.tall, [approval("call-1")]);
    expect(screen.text).toContain("Field 5");
    expect(screen.body.height).toBeGreaterThan(5 * 20);
    // The old cap was half the window less 200 points: 226 here.
    expect(screen.bodyContent.height).toBeGreaterThan(226);
    expect(screen.body.height).toBeCloseTo(screen.bodyContent.height, 0);
    expectPinned(screen);
    // The empty chat above keeps the rest of the room.
    expect(screen.dock.top).toBeGreaterThan(HEADER + 100);
  });

  test("on a small phone a three-row card fits whole", async () => {
    reviews.set("call-1", review("call-1", 3));
    const screen = await layOut(screens.small, [approval("call-1")]);
    expect(screen.body.height).toBeCloseTo(screen.bodyContent.height, 0);
    expect(screen.dock.top).toBeGreaterThan(HEADER);
    expectPinned(screen);
  });

  test("on a small phone a seven-row card takes the whole room before it scrolls", async () => {
    reviews.set("call-1", review("call-1", 7));
    const screen = await layOut(screens.small, [approval("call-1")]);
    // The old cap was 134 points on this screen.
    expect(screen.body.height).toBeGreaterThan(134 + 60);
    expect(screen.body.height).toBeLessThan(screen.bodyContent.height);
    expect(screen.dock.top).toBeCloseTo(HEADER, 0);
    expectPinned(screen);
  });

  test("a review taller than the room scrolls between the pinned title and buttons", async () => {
    reviews.set("call-1", review("call-1", 14, "A long value that wraps over two lines here"));
    const screen = await layOut(screens.small, [approval("call-1")]);
    expect(screen.body.height).toBeLessThan(screen.bodyContent.height - 20);
    expect(screen.body.height).toBeGreaterThan(0);
    // It uses the whole room: the dock reaches the chat header.
    expect(screen.dock.top).toBeCloseTo(HEADER, 0);
    expectPinned(screen);
  });

  test("the keyboard's height comes out of the room", async () => {
    reviews.set("call-1", review("call-1", 14, "A long value that wraps over two lines here"));
    const closed = await layOut(screens.small, [approval("call-1")]);
    const closedBody = closed.body.height;
    await unmount?.();
    unmount = null;
    const open = await layOut(screens.small, [approval("call-1")], 260);
    expect(open.body.height).toBeLessThan(closedBody - 200);
    expectPinned(open);
  });

  test("a clipped review keeps a visible scroll indicator as the keyboard and reader move", async () => {
    reviews.set("call-1", review("call-1", 3, "Long text to review before sending. ".repeat(15)));
    const screen = await layOut(screens.small, [approval("call-1")], 260);
    const indicator = () =>
      screen.container.querySelector('[data-testid="og-review-scroll-thumb"]');
    const top = () => Number(JSON.parse(indicator()?.getAttribute("data-style") ?? "{}").top);
    const resize = async (height: number, content: number) =>
      actRun(() => {
        reviewScroll?.onContentSizeChange?.(300, content);
        reviewScroll?.onLayout?.({ nativeEvent: { layout: { height } } });
      });

    expect(screen.body.height).toBeLessThan(screen.bodyContent.height);
    expectPinned(screen);
    expect(indicator()).toBeNull();
    await resize(screen.body.height, screen.bodyContent.height);
    expect(indicator()).not.toBeNull();
    expect(top()).toBe(0);
    await actRun(() => {
      reviewScroll?.onScroll?.({ nativeEvent: { contentOffset: { y: 80 } } });
    });
    expect(top()).toBeGreaterThan(0);
    await resize(screen.bodyContent.height, screen.bodyContent.height);
    expect(indicator()).toBeNull();
  });

  test("a review with more below says so, and keeps the cue's room at the end", async () => {
    reviews.set("call-1", review("call-1", 14, "A long value that wraps over two lines here"));
    const screen = await layOut(screens.small, [approval("call-1")]);
    const find = (id: string) => screen.container.querySelector(`[data-testid="${id}"]`);
    const style = (id: string) => JSON.parse(find(id)?.getAttribute("data-style") ?? "{}") as Style;
    const measure = async (scrollTop: number) => {
      const root = screen.container.firstElementChild!;
      const layout = new Layout(root, screens.small.width, screens.small.height);
      const height = (element: Element) => ({
        nativeEvent: { layout: { height: layout.box(element).height } },
      });
      const scroll = find("og-review-room")!.querySelector('[data-kind="scroll"]')!;
      const content = layout.box(scroll.firstElementChild).height;
      await actRun(() => {
        reviewRoom?.onLayout?.(height(find("og-review-room")!));
        reviewScroll?.onLayout?.(height(scroll));
        reviewScroll?.onContentSizeChange?.(300, content);
        reviewScroll?.onScroll?.({ nativeEvent: { contentOffset: { y: scrollTop } } });
      });
      return {
        room: layout.box(find("og-review-room")).height,
        frame: layout.box(scroll).height,
        content,
        end: content - layout.box(scroll).height,
        buttons: screen.buttons.map((_, index) => {
          const all = [...screen.container.querySelectorAll('[data-kind="button"]')].filter(
            (entry) => ["Send", "Decline"].includes(entry.textContent?.trim() ?? ""),
          );
          return layout.box(all[index]).bottom;
        }),
      };
    };
    expect(find("og-review-below")).toBeNull();
    const before = await measure(0);
    expect(find("og-review-below")?.textContent).toContain("More below");
    expect(style("og-review-below").opacity).toBe(1);
    expect(style("og-review-above").backgroundColor).toBe("transparent");
    // The cue takes its room from the review: the buttons stay where they were.
    const after = await measure(80);
    expect(after.room).toBeCloseTo(before.room, 0);
    expect(after.frame).toBeLessThan(before.frame - 20);
    expect(after.frame).toBeGreaterThan(100);
    for (const [index, bottom] of after.buttons.entries())
      expect(bottom).toBeCloseTo(before.buttons[index]!, 0);
    expect(style("og-review-above").backgroundColor).not.toBe("transparent");
    // At the end the words go, but not their room, so nothing moves.
    await measure(after.end);
    expect(style("og-review-below").opacity).toBe(0);
    expect((await measure(after.end)).frame).toBeCloseTo(after.frame, 0);
  });

  test("a review that fits, or has almost no room, shows no cue", async () => {
    const screen = await layOut(screens.tall, [approval("call-1")]);
    const find = () => screen.container.querySelector('[data-testid="og-review-below"]');
    const resize = (room: number, content: number) =>
      actRun(() => {
        reviewRoom?.onLayout?.({ nativeEvent: { layout: { height: room } } });
        reviewScroll?.onLayout?.({ nativeEvent: { layout: { height: room } } });
        reviewScroll?.onContentSizeChange?.(300, content);
      });
    await resize(screen.body.height, screen.bodyContent.height);
    expect(find()).toBeNull();
    // Growing past its room shows it; the room of a small phone's keyboard is too little for it.
    await resize(200, 400);
    expect(find()).not.toBeNull();
    await resize(60, 400);
    expect(find()).toBeNull();
  });

  for (const scale of [1, 2.4]) {
    test(`a chat opened before its model is known shows its card where it stays (text ${scale}×)`, async () => {
      fontScale = scale;
      const place = async (options: typeof composerOptions) => {
        composerOptions = options;
        const { card, buttons, surface } = await layOut(screens.tall, [approval("call-1")]);
        await unmount?.();
        unmount = null;
        return { card, buttons, surface };
      };
      const model = createElement(ComposerPill, { label: "Model", onPress: () => {} });
      const known = await place({ options: model });
      const pending = await place({ options: null, optionsPending: true });
      expect(pending).toEqual(known);
      // Without the prop there are no options: one row, as before.
      const none = await place({ options: null });
      expect(none.surface.height).toBeLessThan(known.surface.height - 20);
    });
  }

  test("a tall phone gives a long review the room the small one lacks", async () => {
    reviews.set("call-1", review("call-1", 9));
    const small = await layOut(screens.small, [approval("call-1")]);
    expect(small.body.height).toBeLessThan(small.bodyContent.height);
    await unmount?.();
    unmount = null;
    reviews.set("call-1", review("call-1", 9));
    const tall = await layOut(screens.tall, [approval("call-1")]);
    expect(tall.body.height).toBeCloseTo(tall.bodyContent.height, 0);
    expectPinned(tall);
  });

  test("several approvals scroll as a list inside the room", async () => {
    const screen = await layOut(screens.small, [
      approval("call-1"),
      approval("call-2"),
      approval("call-3"),
    ]);
    expect(screen.dock.height).toBeLessThanOrEqual(screen.region.height + 0.5);
    expect(screen.dock.top).toBeGreaterThanOrEqual(screen.region.top - 0.5);
    expect(screen.surface.bottom).toBeLessThanOrEqual(screens.small.height);
  });

  // An approval card at the largest text size (1 Dec 2026): its title grew to
  // the full body scale and split a long word, and with the title pinned the
  // card was taller than the room, so Allow and Deny sat under the composer.
  const AX5 = 3.12;
  const longTitle = "Vil du slå på stemmegjenkjenning for dette møtet?";

  test("at AX5 on a small phone the answer buttons stay above the composer", async () => {
    fontScale = AX5;
    reviews.set("call-1", { ...review("call-1", 3), title: longTitle });
    const screen = await layOut(screens.small, [approval("call-1")]);
    expect(screen.buttons).toHaveLength(2);
    for (const button of screen.buttons) {
      expect(button.height).toBeGreaterThan(0);
      expect(button.top).toBeGreaterThanOrEqual(HEADER);
      expect(button.bottom).toBeLessThanOrEqual(screen.surface.top);
    }
    expect(screen.dock.height).toBeLessThanOrEqual(screen.region.height + 0.5);
    // The title scrolls with the review, so only the buttons are pinned.
    expect(screen.bodyElement?.contains(screen.titleElement ?? null)).toBe(true);
    expect(screen.body.height).toBeLessThan(screen.bodyContent.height);
    // It grows like a heading, not like body text.
    expect(screen.titleElement?.getAttribute("data-max-scale")).toBe("2");
  });

  test("at the default size the title stays pinned above the review", async () => {
    reviews.set("call-1", { ...review("call-1", 3), title: longTitle });
    const screen = await layOut(screens.small, [approval("call-1")]);
    expect(screen.bodyElement?.contains(screen.titleElement ?? null)).toBe(false);
    expect(screen.title.bottom).toBeLessThanOrEqual(screen.body.top);
    expectPinned(screen);
  });
});
