import { expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import Yoga, {
  Align,
  Edge,
  FlexDirection,
  Gutter,
  MeasureMode,
  Overflow,
  PositionType,
  type Node as YogaNode,
} from "yoga-layout";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The rolling activity reel is a one-line window (24pt at the default text
 * size) that clips its face. A long compact title kept its full width beside
 * the icon and ran past the window's edge, so its ellipsis was never seen; a
 * title the renderer drew itself had no line limit and could grow taller than
 * the window.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins that record their kind, flattened style and line limit. The
 * rendered tree is then laid out with Yoga, the engine React Native uses.
 */
type Style = Record<string, unknown>;
function flatten(style: unknown): Style {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? { ...(style as Style) } : {};
}
type HostProps = {
  children?: ReactNode;
  style?: unknown;
  numberOfLines?: number;
  testID?: string;
};
function host(kind: "view" | "text") {
  return function Host(props: HostProps) {
    return createElement(
      kind === "text" ? "span" : "div",
      {
        "data-kind": kind,
        "data-style": JSON.stringify(flatten(props.style)),
        "data-lines": props.numberOfLines,
        "data-testid": props.testID,
      },
      props.children,
    );
  };
}
mock.module("react-native", () => ({
  View: host("view"),
  Text: host("text"),
  ScrollView: host("view"),
  Pressable: host("view"),
  ActivityIndicator: () => null,
  Animated: { View: host("view"), Text: host("text") },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  useWindowDimensions: () => ({ width: 393, height: 852, fontScale: 1 }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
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

registerDom();

const { Text, View } = await import("react-native");
const { ActivityDisclosure } = await import("../src/timeline/primitives");

// ---------------------------------------------------------------- layout ---

function applyStyle(node: YogaNode, style: Style) {
  const size = (value: unknown) => value as number | `${number}%` | undefined;
  if (style.width !== undefined) node.setWidth(size(style.width));
  if (style.height !== undefined) node.setHeight(size(style.height));
  if (style.minWidth !== undefined) node.setMinWidth(size(style.minWidth));
  if (style.maxWidth !== undefined) node.setMaxWidth(size(style.maxWidth));
  if (style.maxHeight !== undefined) node.setMaxHeight(size(style.maxHeight));
  if (typeof style.flex === "number") node.setFlex(style.flex);
  if (typeof style.flexGrow === "number") node.setFlexGrow(style.flexGrow);
  if (typeof style.flexShrink === "number") node.setFlexShrink(style.flexShrink);
  if (style.flexDirection === "row") node.setFlexDirection(FlexDirection.Row);
  if (style.alignItems === "center") node.setAlignItems(Align.Center);
  if (typeof style.gap === "number") node.setGap(Gutter.All, style.gap);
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

/** Text is about half its font size wide per character and wraps in whole lines. */
function measureText(element: Element, style: Style) {
  const fontSize = typeof style.fontSize === "number" ? style.fontSize : 14;
  const lineHeight = typeof style.lineHeight === "number" ? style.lineHeight : fontSize * 1.3;
  const maxLines = Number(element.getAttribute("data-lines")) || Infinity;
  const textWidth = (element.textContent ?? "").length * fontSize * 0.55;
  return (width: number, widthMode: MeasureMode) => {
    if (widthMode === MeasureMode.Undefined || textWidth <= width) {
      return { width: textWidth, height: lineHeight };
    }
    const lines = Math.min(maxLines, Math.ceil(textWidth / Math.max(1, width)));
    return { width, height: lines * lineHeight };
  };
}

type Box = { left: number; right: number; top: number; bottom: number; width: number };
function layout(root: Element, width: number): Map<Element, Box> {
  const laid: { node: YogaNode; element: Element; parent: number }[] = [];
  const build = (element: Element, parent: number): YogaNode => {
    const node = Yoga.Node.create();
    const style = JSON.parse(element.getAttribute("data-style") ?? "{}") as Style;
    applyStyle(node, style);
    const index = laid.push({ node, element, parent }) - 1;
    if (element.getAttribute("data-kind") === "text") {
      node.setMeasureFunc(measureText(element, style));
      return node;
    }
    for (const child of element.children)
      node.insertChild(build(child, index), node.getChildCount());
    return node;
  };
  const yogaRoot = build(root, -1);
  yogaRoot.calculateLayout(width, 200);
  const boxes = new Map<Element, Box>();
  const origins: { left: number; top: number }[] = [];
  for (const { node, element, parent } of laid) {
    const origin = parent >= 0 ? origins[parent]! : { left: 0, top: 0 };
    const left = origin.left + node.getComputedLeft();
    const top = origin.top + node.getComputedTop();
    origins.push({ left, top });
    const w = node.getComputedWidth();
    boxes.set(element, {
      left,
      right: left + w,
      top,
      bottom: top + node.getComputedHeight(),
      width: w,
    });
  }
  yogaRoot.freeRecursive();
  return boxes;
}

// -------------------------------------------------------------- the reel ---

const WINDOW = 280;
const LONG =
  "Updating the quarterly planning document with the latest supplier figures and delivery dates";

/** The compact row inside a copy of the rolling window and its face. */
async function reel(title: ReactNode, preview?: string) {
  const view = await renderComponent(
    <View testID="window" style={{ width: WINDOW, height: 24, overflow: "hidden" }}>
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <ActivityDisclosure
          compact
          icon={<View style={{ width: 14, height: 14 }} />}
          title={title}
          preview={preview}
        />
      </View>
    </View>,
  );
  const root = view.container.querySelector('[data-testid="window"]')!;
  const boxes = layout(root, WINDOW);
  const box = (testID: string) =>
    boxes.get(view.container.querySelector(`[data-testid="${testID}"]`)!)!;
  const previewText = [...view.container.querySelectorAll("span")].find(
    (span) => span.textContent === preview,
  );
  return {
    window: box("window"),
    title: box("activity-reel-title"),
    preview: previewText ? boxes.get(previewText)! : null,
    unmount: () => view.unmount(),
  };
}

test("a long title ends inside the window, so its ellipsis shows", async () => {
  const laid = await reel(LONG);
  try {
    expect(laid.title.right).toBeLessThanOrEqual(laid.window.right);
    // With nothing beside it, it takes all the room the icon leaves.
    expect(laid.title.right).toBe(laid.window.right);
  } finally {
    await laid.unmount();
  }
});

test("a long title followed by details leaves them room", async () => {
  const laid = await reel(LONG, "docs/planning/quarterly.md");
  try {
    expect(laid.title.width).toBeLessThanOrEqual(WINDOW * 0.75);
    expect(laid.preview!.width).toBeGreaterThan(0);
    expect(laid.preview!.right).toBeLessThanOrEqual(laid.window.right);
  } finally {
    await laid.unmount();
  }
});

test("a title the renderer drew itself stays one line inside the window", async () => {
  const laid = await reel(<Text style={{ fontSize: 13, lineHeight: 20 }}>{LONG}</Text>);
  try {
    expect(laid.title.bottom - laid.title.top).toBe(20);
    expect(laid.title.top).toBeGreaterThanOrEqual(laid.window.top);
    expect(laid.title.bottom).toBeLessThanOrEqual(laid.window.bottom);
    expect(laid.title.right).toBeLessThanOrEqual(laid.window.right);
  } finally {
    await laid.unmount();
  }
});
