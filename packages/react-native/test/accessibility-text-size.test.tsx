import { expect, mock, test } from "bun:test";
import type { Session } from "@opengeni/sdk";
import { createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The main surfaces at the largest accessibility text sizes (iOS AX4–AX5,
 * a font scale of about 3.1): glyphs beside text grow with it, meaningful
 * labels wrap instead of being cut off ("6 Lun…" for a model), and controls
 * keep a whole 44 pt target. At the default size nothing changes.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins: text records its line limit, glyphs their drawn size and
 * pressables their touch target.
 */
let fontScale = 1;
type Slop = number | { top?: number; bottom?: number; left?: number; right?: number };
function host(tag: string) {
  return function Host(props: { children?: ReactNode; testID?: string }) {
    return createElement(tag, { "data-testid": props.testID }, props.children);
  };
}
function TextHost(props: { children?: ReactNode; numberOfLines?: number }) {
  return createElement(
    "span",
    { "data-lines": props.numberOfLines === undefined ? "none" : String(props.numberOfLines) },
    props.children,
  );
}
function slopOf(slop: Slop | undefined): { vertical: number; horizontal: number } {
  if (slop === undefined) return { vertical: 0, horizontal: 0 };
  if (typeof slop === "number") return { vertical: slop, horizontal: slop };
  return {
    vertical: Math.min(slop.top ?? 0, slop.bottom ?? 0),
    horizontal: Math.min(slop.left ?? 0, slop.right ?? 0),
  };
}
type BoxStyle = { height?: number; minHeight?: number };
function flatten(style: unknown): BoxStyle {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return (style ?? {}) as BoxStyle;
}
mock.module("react-native", () => ({
  View: host("div"),
  Text: TextHost,
  ScrollView: host("div"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  FlatList: host("div"),
  Image: host("img"),
  TextInput: () => createElement("textarea"),
  Animated: {
    View: host("div"),
    Text: TextHost,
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
  ActivityIndicator: () => null,
  Pressable: (props: {
    accessibilityLabel?: string;
    hitSlop?: Slop;
    style?: unknown;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  }) => {
    const style = flatten(
      typeof props.style === "function" ? props.style({ pressed: false }) : props.style,
    );
    const { vertical } = slopOf(props.hitSlop);
    const height = style.height ?? style.minHeight;
    return createElement(
      "button",
      {
        "aria-label": props.accessibilityLabel,
        "data-target-height": height === undefined ? undefined : String(height + 2 * vertical),
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  },
  AccessibilityInfo: {
    isReduceTransparencyEnabled: async () => false,
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: {
    metrics: () => undefined,
    addListener: () => ({ remove: () => {} }),
    dismiss: () => {},
  },
  NativeModules: {},
  StatusBar: { currentHeight: 24 },
  TurboModuleRegistry: { get: () => ({ getConstants: () => ({ isEdgeToEdge: true }) }) },
  useWindowDimensions: () => ({ width: 375, height: 667, fontScale }),
  Platform: {
    OS: "ios",
    constants: { reactNativeVersion: { major: 0, minor: 86 } },
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("expo-glass-effect", () => ({
  GlassView: host("div"),
  isLiquidGlassAvailable: () => false,
}));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: (props: { width?: number; children?: ReactNode }) =>
      createElement("svg", { "data-size": String(props.width) }, props.children),
    Circle: nothing,
    Ellipse: nothing,
    Line: nothing,
    Path: nothing,
    Polygon: nothing,
    Polyline: nothing,
    Rect: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: TextHost, ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: {
    bezier: () => (value: number) => value,
    linear: (value: number) => value,
    inOut: () => (value: number) => value,
    ease: (value: number) => value,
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

registerDom();

const { SessionRow } = await import("../src/timeline/session-list");
const { ComposerPill, SessionComposer } = await import("../src/timeline/composer");
const { ActivityDisclosure } = await import("../src/timeline/primitives");
const { Button } = await import("../src/timeline/controls");

const AX5 = 3.1;

function session(): Session {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    status: "idle",
    title: "Quarterly roof inspection follow-up with photos",
    titleSource: "user",
    model: "gpt-5",
    pinned: true,
    resources: [],
    metadata: {},
    updatedAt: "2026-11-08T10:00:00.000Z",
  } as unknown as Session;
}

async function at<T>(
  scale: number,
  element: ReturnType<typeof createElement>,
  read: (root: HTMLElement) => T,
) {
  fontScale = scale;
  const rendered = await renderComponent(element);
  try {
    return read(rendered.container as HTMLElement);
  } finally {
    await rendered.unmount();
    fontScale = 1;
  }
}

function labelLines(root: HTMLElement, text: string): string | null {
  const spans = [...root.querySelectorAll("span[data-lines]")].filter((span) =>
    span.textContent?.includes(text),
  );
  // The innermost span holding the text: the label itself.
  return spans.at(-1)?.getAttribute("data-lines") ?? null;
}

function glyphSizes(root: HTMLElement): number[] {
  return [...root.querySelectorAll("svg[data-size]")].map((svg) =>
    Number(svg.getAttribute("data-size")),
  );
}

test("a session row's title wraps and its glyphs grow at the largest text size", async () => {
  const row = () =>
    createElement(SessionRow, {
      session: session(),
      models: [],
      onPress: () => {},
      workspaceName: "Field operations",
    });
  const large = await at(AX5, row(), (root) => ({
    title: labelLines(root, "Quarterly roof inspection"),
    workspace: labelLines(root, "Field operations"),
    glyphs: glyphSizes(root),
  }));
  expect(large.title).toBe("none");
  expect(large.workspace).toBe("none");
  // Folder and pin (11 pt) and the model mark (12 pt), all grown with the text.
  expect(large.glyphs).toEqual(
    expect.arrayContaining([Math.round(11 * AX5), Math.round(12 * AX5)]),
  );
  expect(large.glyphs.filter((size) => size < 30)).toEqual([]);

  const normal = await at(1, row(), (root) => ({
    title: labelLines(root, "Quarterly roof inspection"),
    glyphs: glyphSizes(root),
  }));
  expect(normal.title).toBe("1");
  expect(normal.glyphs).toEqual(expect.arrayContaining([11, 12]));
});

test("the composer's model pill gets its own line and shows the whole name", async () => {
  const composer = () =>
    createElement(SessionComposer, {
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      canSend: false,
      options: createElement(ComposerPill, {
        label: "GPT-6 Luna",
        detail: "High",
        onPress: () => {},
      }),
    });
  const large = await at(AX5, composer(), (root) => ({
    line: root.querySelector("[data-testid='composer-options-line']") !== null,
    pill: labelLines(root, "GPT-6 Luna"),
    detail: root.querySelector("[data-testid='composer-options-line']")?.textContent ?? "",
  }));
  expect(large.line).toBe(true);
  expect(large.pill).toBe("none");
  expect(large.detail).toContain("High");

  const normal = await at(1, composer(), (root) => ({
    line: root.querySelector("[data-testid='composer-options-line']") !== null,
    pill: labelLines(root, "GPT-6 Luna"),
  }));
  expect(normal.line).toBe(false);
  expect(normal.pill).toBe("1");
});

test("a work row's icon grows with its title, which wraps", async () => {
  const row = () =>
    createElement(ActivityDisclosure, {
      icon: "globe",
      title: "Searched the web for local building permit rules",
      expandable: false,
    });
  const large = await at(AX5, row(), (root) => ({
    title: labelLines(root, "Searched the web"),
    glyphs: glyphSizes(root),
  }));
  expect(large.title).toBe("none");
  expect(large.glyphs).toContain(Math.round(14 * AX5));
  const normal = await at(1, row(), (root) => glyphSizes(root));
  expect(normal).toContain(14);
});

test("a labelled button's icon grows, and its 32 pt height has a whole 44 pt target", async () => {
  const button = () =>
    createElement(Button, { label: "Retry", icon: "rotate-ccw", onPress: () => {} });
  const large = await at(AX5, button(), (root) => ({
    glyphs: glyphSizes(root),
    target: Number(root.querySelector("button")?.getAttribute("data-target-height")),
  }));
  expect(large.glyphs).toEqual([Math.round(14 * AX5)]);
  expect(large.target).toBeGreaterThanOrEqual(44);
  const normal = await at(1, button(), (root) => glyphSizes(root));
  expect(normal).toEqual([14]);
});
