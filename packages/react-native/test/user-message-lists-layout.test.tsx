import { expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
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
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * A person's own message sizes its bubble to its content. List text that
 * starts from no width (`flex: 1`) therefore got none: the bubble showed the
 * numbers or dots and hid the words. A scroll view around code that grows
 * (React Native's default) made the bubble as tall as the screen.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins that record their kind and flattened style. The rendered tree is
 * then laid out with Yoga, the engine React Native uses. Fonts are not
 * measured: a character is about half its font size wide.
 */
type Style = Record<string, unknown>;
function flatten(style: unknown): Style {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? { ...(style as Style) } : {};
}
type HostProps = { children?: ReactNode; style?: unknown; testID?: string };
function host(kind: "view" | "text" | "sideways") {
  return function Host({ children, style, testID }: HostProps) {
    return createElement(
      kind === "text" ? "span" : "div",
      {
        "data-kind": kind,
        "data-style": JSON.stringify(
          flatten(typeof style === "function" ? style({ pressed: false }) : style),
        ),
        "data-testid": testID,
      },
      typeof children === "function"
        ? (children as (state: unknown) => ReactNode)({ pressed: false })
        : children,
    );
  };
}
const nothing = () => null;
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native", () => ({
  View: host("view"),
  Text: host("text"),
  ScrollView: host("sideways"),
  Pressable: host("view"),
  Image: nothing,
  ActivityIndicator: nothing,
  TouchableWithoutFeedback: host("view"),
  Animated: {
    View: host("view"),
    Text: host("text"),
    Value: class {
      interpolate() {
        return 0;
      }
    },
  },
  Easing: { out: (value: unknown) => value, quad: 0 },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  Linking: {},
  Modal: nothing,
  PanResponder: { create: () => ({ panHandlers: {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1 }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: {
    create: (styles: unknown) => styles,
    flatten,
    hairlineWidth: 1,
    absoluteFill: {},
  },
}));
mock.module("react-native-svg", () => ({
  default: nothing,
  Circle: nothing,
  Defs: nothing,
  Line: nothing,
  LinearGradient: nothing,
  Path: nothing,
  Polyline: nothing,
  Rect: nothing,
  Stop: nothing,
}));
mock.module("react-native-svg/css", () => ({ SvgCss: nothing, SvgCssUri: nothing }));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("react-native-reanimated", () => ({
  default: { View: host("view"), Text: host("text"), ScrollView: host("view") },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
mock.module("../src/timeline/markdown-math", () => ({
  DisplayMath: nothing,
  InlineMath: nothing,
}));
mock.module("../src/timeline/interactive-answer", () => ({ NativeInteractiveAnswer: nothing }));

registerDom();
const { View } = await import("react-native");
const { createWebMarkdownRenderer } = await import("../src/timeline/markdown");
const { UserMessageRow } = await import("../src/timeline/message-timeline/user-messages");

// ---------------------------------------------------------------- layout ---

const EDGES = [
  ["", Edge.All],
  ["Horizontal", Edge.Horizontal],
  ["Vertical", Edge.Vertical],
  ["Top", Edge.Top],
  ["Bottom", Edge.Bottom],
  ["Left", Edge.Left],
  ["Right", Edge.Right],
] as const;
// React Native lays out with Yoga's older rules, where growing content fills
// the room its message is measured in.
const RULES = Yoga.Config.create();
RULES.setErrata(Errata.All);
const SCREEN = 800;

const ALIGN: Record<string, Align> = {
  center: Align.Center,
  "flex-start": Align.FlexStart,
  "flex-end": Align.FlexEnd,
  stretch: Align.Stretch,
};

function applyStyle(node: YogaNode, style: Style) {
  type Size = number | `${number}%` | undefined;
  const number = (key: string) => (typeof style[key] === "number" ? (style[key] as number) : null);
  if (style.width !== undefined) node.setWidth(style.width as Size);
  if (style.height !== undefined) node.setHeight(style.height as Size);
  if (style.minWidth !== undefined) node.setMinWidth(style.minWidth as Size);
  if (style.minHeight !== undefined) node.setMinHeight(style.minHeight as Size);
  if (style.maxWidth !== undefined) node.setMaxWidth(style.maxWidth as Size);
  if (number("flex") !== null) node.setFlex(number("flex")!);
  if (number("flexGrow") !== null) node.setFlexGrow(number("flexGrow")!);
  if (number("flexShrink") !== null) node.setFlexShrink(number("flexShrink")!);
  if (style.flexDirection === "row") node.setFlexDirection(FlexDirection.Row);
  if (style.flexWrap === "wrap") node.setFlexWrap(Wrap.Wrap);
  if (style.justifyContent === "center") node.setJustifyContent(Justify.Center);
  if (typeof style.alignItems === "string") node.setAlignItems(ALIGN[style.alignItems]!);
  if (typeof style.alignSelf === "string") node.setAlignSelf(ALIGN[style.alignSelf]!);
  if (number("gap") !== null) node.setGap(Gutter.All, number("gap")!);
  if (style.position === "absolute") node.setPositionType(PositionType.Absolute);
  if (style.overflow === "hidden") node.setOverflow(Overflow.Hidden);
  if (number("borderWidth") !== null) node.setBorder(Edge.All, number("borderWidth")!);
  if (number("borderLeftWidth") !== null) node.setBorder(Edge.Left, number("borderLeftWidth")!);
  for (const [name, edge] of EDGES) {
    if (number(`padding${name}`) !== null) node.setPadding(edge, number(`padding${name}`)!);
    if (number(`margin${name}`) !== null) node.setMargin(edge, number(`margin${name}`)!);
  }
}

/** A nested run's size counts for the whole text, as the outer one often has none. */
function fontOf(element: Element): { size: number; line: number } {
  let size = 14;
  let line = 0;
  for (const run of [element, ...element.querySelectorAll("[data-style]")]) {
    const style = JSON.parse(run.getAttribute("data-style") ?? "{}") as Style;
    if (typeof style.fontSize === "number") size = Math.max(size, style.fontSize);
    if (typeof style.lineHeight === "number") line = Math.max(line, style.lineHeight);
  }
  return { size, line: line || size * 1.3 };
}

function measureText(element: Element) {
  const { size, line } = fontOf(element);
  const lengths = (element.textContent ?? "").split("\n").map((part) => part.length * size * 0.5);
  return (width: number, mode: MeasureMode) => {
    const room = mode === MeasureMode.Undefined ? Infinity : Math.max(1, width);
    const lines = lengths.reduce((sum, length) => sum + Math.max(1, Math.ceil(length / room)), 0);
    const widest = Math.min(room, Math.max(...lengths));
    return { width: mode === MeasureMode.Exactly ? width : widest, height: lines * line };
  };
}

type Box = { left: number; right: number; top: number; bottom: number };
function layout(root: Element, width: number): Map<Element, Box> {
  const laid: { node: YogaNode; element: Element; parent: number }[] = [];
  const build = (element: Element, parent: number): YogaNode => {
    const node = Yoga.Node.createWithConfig(RULES);
    const kind = element.getAttribute("data-kind");
    const own = JSON.parse(element.getAttribute("data-style") ?? "{}") as Style;
    // React Native's own style for a horizontal scroll view comes first.
    applyStyle(node, kind === "sideways" ? { flexGrow: 1, flexShrink: 1, ...own } : own);
    const index = laid.push({ node, element, parent }) - 1;
    if (kind === "text") {
      node.setMeasureFunc(measureText(element));
      return node;
    }
    if (kind === "sideways") {
      node.setFlexDirection(FlexDirection.Row);
      node.setOverflow(Overflow.Scroll);
    }
    for (const child of element.children)
      node.insertChild(build(child, index), node.getChildCount());
    return node;
  };
  const screen = Yoga.Node.createWithConfig(RULES);
  screen.insertChild(build(root, -1), 0);
  screen.calculateLayout(width, SCREEN);
  const boxes = new Map<Element, Box>();
  const origins: { left: number; top: number }[] = [];
  for (const { node, element, parent } of laid) {
    const origin = parent >= 0 ? origins[parent]! : { left: 0, top: 0 };
    const left = origin.left + node.getComputedLeft();
    const top = origin.top + node.getComputedTop();
    origins.push({ left, top });
    boxes.set(element, {
      left,
      right: left + node.getComputedWidth(),
      top,
      bottom: top + node.getComputedHeight(),
    });
  }
  screen.freeRecursive();
  return boxes;
}

// ------------------------------------------------------------ the message ---

const renderMarkdown = createWebMarkdownRenderer({});
const ROOM = 358;

async function laidOut(content: ReactNode) {
  const view = await renderComponent(
    <View testID="room" style={{ width: ROOM }}>
      {content}
    </View>,
  );
  const boxes = layout(view.container.querySelector('[data-testid="room"]')!, ROOM);
  const texts = [...view.container.querySelectorAll('[data-kind="text"]')]
    .filter((element) => !element.parentElement!.closest('[data-kind="text"]'))
    .map((element) => {
      const { size, line } = fontOf(element);
      return {
        text: element.textContent ?? "",
        box: boxes.get(element)!,
        /** Whether the box has room for all its characters. */
        fits: (box: Box) =>
          Math.floor((box.right - box.left + 0.5) / (size * 0.5)) *
            Math.round((box.bottom - box.top) / line) >=
          (element.textContent ?? "").length,
      };
    });
  const content_ = view.container.querySelector('[data-testid="user-message-content"]');
  // The bubble is the first box around the message that has a background.
  let bubble: Element | null = content_;
  while (
    bubble &&
    !(JSON.parse(bubble.getAttribute("data-style") ?? "{}") as Style).backgroundColor
  )
    bubble = bubble.parentElement;
  const result = { texts, bubble: bubble ? boxes.get(bubble)! : null };
  await view.unmount();
  return result;
}
const own = (text: string) =>
  laidOut(
    <UserMessageRow
      item={
        {
          kind: "user-message",
          id: "1",
          text,
          resources: [],
          occurredAt: "2026-01-01T10:00:00Z",
        } as never
      }
      context={
        { renderMarkdown, turnsWithOutput: new Set(), unloadedStepTurns: new Set() } as never
      }
    />,
  );

const LONG =
  "Bring twenty-five boards of the long kind for the wall upstairs, and fetch them before ten";
const CASES: [string, string][] = [
  ["bullets", "- Bring screws\n- Bring boards"],
  ["numbers", "1. Measure the wall\n2. Cut the boards"],
  ["a date first on a line", "3. november I was at the warehouse."],
  ["a list after ordinary text", "Bring:\n- boards\n- screws for the boards"],
  ["a nested list", `- Kitchen\n  - sink\n  - ${LONG}\n- Bathroom\n  1. tiles\n  2. grout`],
  ["long bullets that wrap", `- ${LONG}\n- Short`],
  ["long numbers that wrap", `1. ${LONG}\n2. Short`],
  ["a list in a quote", "> - boards\n> - screws"],
  ["code", "```\nbun run build\n```"],
  ["code in a list", "- Run this:\n\n  ```\n  bun run build\n  ```"],
];

for (const [name, text] of CASES) {
  test(`${name} in a person's own message: the bubble fits its words`, async () => {
    const { texts, bubble } = await own(text);
    expect(bubble).not.toBeNull();
    for (const { text: words, box, fits } of texts) {
      expect({ words, fits: fits(box) }).toEqual({ words, fits: true });
      expect(box.left).toBeGreaterThanOrEqual(bubble!.left);
      expect(box.right).toBeLessThanOrEqual(bubble!.right);
      expect(box.bottom).toBeLessThanOrEqual(bubble!.bottom);
    }
    // As high as its text: padding and margins, not empty room.
    expect(bubble!.bottom - Math.max(...texts.map(({ box }) => box.bottom))).toBeLessThan(40);
    // Up to its normal maximum, against the right edge.
    expect(bubble!.right - bubble!.left).toBeLessThanOrEqual(ROOM * 0.85 + 0.5);
    expect(bubble!.right).toBe(ROOM);
  });
}

test("a short list keeps the bubble as narrow as its text", async () => {
  const { bubble } = await own("- a\n- b");
  expect(bubble!.right - bubble!.left).toBeLessThan(ROOM / 3);
});

test("in the agent's answer a list still spans the message", async () => {
  for (const text of [`- ${LONG}\n- Short`, `1. ${LONG}\n2. Short`]) {
    const { texts } = await laidOut(renderMarkdown(text, { tone: "body" }));
    const items = texts.filter(({ text: words }) => words === LONG || words === "Short");
    expect(items).toHaveLength(2);
    expect(items[0]!.box.left).toBe(items[1]!.box.left);
    expect(items[0]!.box.right).toBeGreaterThan(ROOM - 12);
    expect(items[0]!.box.right).toBeLessThanOrEqual(ROOM);
  }
});
