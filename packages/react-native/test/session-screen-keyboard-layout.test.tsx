import { afterEach, describe, expect, mock, test } from "bun:test";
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
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * With the keyboard up on iOS (8 Dec 2026), the chat showed an empty band
 * above the keyboard and no composer: the column lifted with the keyboard
 * frame by its bottom padding, and the composer floats at the column's bottom
 * edge with absolute insets, which padding doesn't move. The conversation
 * ended above the keyboard while the composer (field, attach, model, send)
 * stayed behind it.
 *
 * The session screen here is the real one, with the host's live keyboard
 * frame; only the conversation list is a stand-in box. Bun cannot parse
 * react-native's Flow sources, so host components are DOM stand-ins that
 * record their kind and flattened style, laid out with Yoga under React
 * Native's classic errata.
 */
type Style = Record<string, unknown>;
function flatten(style: unknown): Style {
  if (typeof style === "function") return flatten(style({ pressed: false }));
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? { ...(style as Style) } : {};
}
type HostProps = {
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  style?: unknown;
  contentContainerStyle?: unknown;
  accessibilityLabel?: string;
  testID?: string;
};
function host(kind: "view" | "text" | "button" | "input" | "scroll") {
  return function Host(props: HostProps) {
    const own = {
      "data-kind": kind,
      "data-style": JSON.stringify(flatten(props.style)),
      "data-testid": props.testID,
      "aria-label": props.accessibilityLabel,
    };
    if (kind === "input") return createElement("div", own);
    const children =
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
    if (kind === "scroll") {
      return createElement(
        "div",
        own,
        createElement(
          "div",
          {
            "data-kind": "view",
            "data-style": JSON.stringify(flatten(props.contentContainerStyle)),
          },
          children as ReactNode,
        ),
      );
    }
    return createElement(kind === "text" ? "span" : "div", own, children as ReactNode);
  };
}
const WINDOW = { width: 390, height: 844 };
let platform: "ios" | "android" = "ios";
let keyboardMetrics: { height: number; screenY: number } | undefined;
mock.module("react-native", () => ({
  View: host("view"),
  Text: host("text"),
  ScrollView: host("scroll"),
  TextInput: host("input"),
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
  Keyboard: { metrics: () => keyboardMetrics, addListener: () => ({ remove: () => {} }) },
  NativeModules: {},
  StatusBar: { currentHeight: 0 },
  TurboModuleRegistry: { get: () => null },
  useWindowDimensions: () => ({ ...WINDOW, fontScale: 1 }),
  Platform: {
    get OS() {
      return platform;
    },
    constants: { reactNativeVersion: { major: 0, minor: 86 } },
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
mock.module("expo-glass-effect", () => ({
  GlassView: host("view"),
  isLiquidGlassAvailable: () => true,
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
  default: { View: host("view"), Text: host("text"), ScrollView: host("scroll") },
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
  // The live frame comes from the host's provider; Reanimated's own observer
  // must not be what places the composer.
  useAnimatedKeyboard: () => ({ state: { value: 4 }, height: { value: 0 } }),
  useAnimatedStyle: (getStyle: () => unknown) => getStyle(),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

// The conversation: a box that fills its room, with the insets it was given.
const timelinePath = new URL("../src/timeline/message-timeline.tsx", import.meta.url).pathname;
mock.module(timelinePath, () => ({
  MessageTimeline: (props: { overlayInsetBottom?: number }) =>
    createElement("div", {
      "data-kind": "view",
      "data-testid": "timeline",
      "data-style": JSON.stringify({ flex: 1 }),
      "data-overlay-inset": props.overlayInsetBottom,
    }),
}));
const annotationsPath = new URL("../src/timeline/annotations.tsx", import.meta.url).pathname;
mock.module(annotationsPath, () => ({ AnnotationsChip: () => null, AnnotationsSheet: () => null }));
const attachmentsPath = new URL("../src/timeline/message-attachments.tsx", import.meta.url)
  .pathname;
mock.module(attachmentsPath, () => ({ NativeMessageAttachments: () => null }));

const { NativeSessionScreen } = await import("../src/timeline/session-screen");
const { NativeKeyboardFrameProvider, keyboardLiftMargin } =
  await import("../src/timeline/keyboard-frame");
const { composerRestingBottom, SessionComposer } = await import("../src/timeline/composer");
const { useSessionControl } = await import("../../react/src/hooks/use-session-control");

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

/** Text wraps at about half its font size per character, in whole lines. */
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

type Box = { top: number; bottom: number; height: number; left: number; right: number };
function layOutTree(root: Element, width: number, height: number): Map<Element, Box> {
  // React Native lays out with Yoga's classic errata.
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
  const offsets: number[] = [];
  const horizontalOffsets: number[] = [];
  for (const { node, element, parent } of laid) {
    const top = (parent >= 0 ? offsets[parent]! : 0) + node.getComputedTop();
    offsets.push(top);
    const left = (parent >= 0 ? horizontalOffsets[parent]! : 0) + node.getComputedLeft();
    horizontalOffsets.push(left);
    const nodeHeight = node.getComputedHeight();
    boxes.set(element, {
      top,
      bottom: top + nodeHeight,
      height: nodeHeight,
      left,
      right: left + node.getComputedWidth(),
    });
  }
  yogaRoot.freeRecursive();
  config.free();
  return boxes;
}

// ------------------------------------------------------------- the screen ---

const HEADER = 103;
const BOTTOM_INSET = 34;
const client = new Proxy({} as Record<string, unknown>, {
  get(_target, key) {
    if (key === "then" || typeof key !== "string") return undefined;
    return async () => null;
  },
});
const session = {
  id: "session-a",
  workspaceId: "workspace-a",
  status: "idle",
  activeSandboxId: null,
  effectiveControl: { state: "active", controlVersion: 1, controlEtag: "etag-1" },
};
const noop = async () => {};

function Screen(props: { keyboardBottomOffset?: number }) {
  const control = useSessionControl("session-a", {
    client: client as never,
    workspaceId: "workspace-a",
  });
  const controller = {
    sessionId: "session-a",
    workspaceId: "workspace-a",
    client,
    session: { session, refresh: noop, loading: false, error: null },
    events: [],
    timeline: [],
    timelineGroups: [],
    connectionState: "live",
    sessionStatus: "idle",
    initialLoading: false,
    hasOlder: false,
    loadingOlder: false,
    loadOlder: async () => false,
    queue: {
      snapshot: null,
      queue: [],
      pendingInputs: [],
      acceptedSteers: [],
      effectiveControl: session.effectiveControl,
      refresh: noop,
    },
    composer: {
      value: "",
      setValue: () => {},
      send: noop,
      canSend: false,
      sending: false,
      pausing: false,
      resuming: false,
      pause: noop,
      resume: noop,
      annotations: [],
      optimisticMessages: [],
    },
    attachments: { pickImages: noop, addFiles: noop, attachments: [] },
    approvals: [],
    control,
    humanInput: { requests: [], respondingRequestId: null, respond: noop },
    goal: { goal: null },
    lineage: { lineage: null },
    active: true,
    admissionBlocked: false,
    displayStatus: "idle",
    runActive: false,
    error: null,
    refresh: noop,
  };
  return createElement(NativeSessionScreen, {
    controller: controller as never,
    bottomInset: BOTTOM_INSET,
    keyboardBottomOffset: props.keyboardBottomOffset,
    composer: {
      onAttach: () => {},
      voice: { available: true, status: "idle", start: () => {} },
      call: { onPress: () => {} },
      options: createElement(host("button"), {
        accessibilityLabel: "Model",
        style: { width: 120, height: 30 },
      }),
    },
  } as never);
}

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
});

/**
 * The chat under a 103-point header, with the keyboard covering `keyboard`
 * points of the window. A host screen that ends `offset` points above the
 * window's bottom (a tab bar) is that much shorter.
 */
async function layOut(keyboard: number, offset = 0) {
  const frame = { height: { value: keyboard } };
  const View = host("view");
  const rendered = await renderComponent(
    <NativeKeyboardFrameProvider value={frame as never}>
      <View style={{ width: WINDOW.width, height: WINDOW.height - offset }}>
        <View style={{ height: HEADER }} />
        <Screen keyboardBottomOffset={offset} />
      </View>
    </NativeKeyboardFrameProvider>,
  );
  unmount = rendered.unmount;
  await flush();
  const root = rendered.container.firstElementChild!;
  const boxes = layOutTree(root, WINDOW.width, WINDOW.height - offset);
  const box = (element: Element | null | undefined) => {
    const found = element ? boxes.get(element) : undefined;
    if (!found) throw new Error("element was not laid out");
    return found;
  };
  const field = rendered.container.querySelector('[data-kind="input"]');
  const timeline = rendered.container.querySelector('[data-testid="timeline"]');
  // The composer's dock follows the conversation in their shared column.
  const dock = timeline?.nextElementSibling;
  const surface = field?.closest('[data-kind="view"][data-style*="borderRadius"]') ?? field;
  const label = (name: string) =>
    box(rendered.container.querySelector(`[data-kind="button"][aria-label="${name}"]`));
  return {
    keyboardTop: WINDOW.height - keyboard,
    field: box(field),
    timeline: box(timeline),
    dock: box(dock),
    surface: box(surface),
    controls: [label("Attach files"), label("Dictate"), label("Model")],
  };
}

describe("chat screen with the keyboard", () => {
  test("iOS fits both full action frames evenly inside the glass capsule", async () => {
    const View = host("view");
    for (const stacked of [false, true]) {
      const rendered = await renderComponent(
        <View style={{ width: WINDOW.width, height: WINDOW.height }}>
          <SessionComposer
            value="A reply"
            canSend
            onChangeText={() => {}}
            onSend={() => {}}
            onAttach={() => {}}
            {...(stacked ? { options: <View style={{ width: 70, height: 32 }} /> } : {})}
          />
        </View>,
      );
      try {
        const field = rendered.container.querySelector('[data-kind="input"]')!;
        const surface = field.closest('[data-kind="view"][data-style*="borderRadius"]')!;
        const boxes = layOutTree(
          rendered.container.firstElementChild!,
          WINDOW.width,
          WINDOW.height,
        );
        const glass = boxes.get(surface)!;
        const attach = boxes.get(rendered.container.querySelector('[aria-label="Attach files"]')!)!;
        const send = boxes.get(rendered.container.querySelector('[aria-label="Send message"]')!)!;
        expect(attach.left - glass.left).toBe(8);
        expect(glass.right - send.right).toBe(8);
        expect(attach.bottom).toBeLessThanOrEqual(glass.bottom - 8);
        expect(send.bottom).toBeLessThanOrEqual(glass.bottom - 8);
      } finally {
        await rendered.unmount();
      }
    }
  });

  test("Android inline composer keeps its field above the keyboard when a tall review is also visible", async () => {
    platform = "android";
    const keyboardTop = 470;
    keyboardMetrics = { height: WINDOW.height - keyboardTop, screenY: keyboardTop };
    const View = host("view");
    try {
      const rendered = await renderComponent(
        <View style={{ width: WINDOW.width, height: WINDOW.height }}>
          <View style={{ height: HEADER }} />
          <View style={{ flex: 1 }}>
            <View style={{ flex: 1 }} />
            <SessionComposer
              value="A reply"
              canSend
              onChangeText={() => {}}
              onSend={() => {}}
              above={<View style={{ height: 520, flexShrink: 1 }} />}
            />
          </View>
        </View>,
      );
      unmount = rendered.unmount;
      const boxes = layOutTree(rendered.container.firstElementChild!, WINDOW.width, WINDOW.height);
      const field = boxes.get(rendered.container.querySelector('[data-kind="input"]')!)!;
      expect(field.bottom).toBeLessThan(keyboardTop);
      expect(field.height).toBeGreaterThanOrEqual(48);
    } finally {
      platform = "ios";
      keyboardMetrics = undefined;
    }
  });

  test("keyboard up: the whole composer sits right on the keyboard, with no band above it", async () => {
    const screen = await layOut(336);
    // The composer's surface ends 8 points above the keyboard…
    expect(screen.surface.bottom).toBeCloseTo(screen.keyboardTop - 8, 0);
    // …with the field and every control above the keyboard, not behind it.
    expect(screen.field.bottom).toBeLessThanOrEqual(screen.keyboardTop);
    for (const control of screen.controls) {
      expect(control.height).toBeGreaterThan(0);
      expect(control.bottom).toBeLessThanOrEqual(screen.keyboardTop);
      expect(control.top).toBeGreaterThan(HEADER);
    }
    // The conversation and the composer share one room: the conversation
    // runs down under the composer (whose height insets its content), so no
    // empty band opens between them. Only the composer's resting padding,
    // hidden by the keyboard, sits below its surface.
    const resting = composerRestingBottom({ floating: true, ios: true, bottomInset: BOTTOM_INSET });
    expect(screen.timeline.bottom).toBeCloseTo(screen.dock.bottom, 0);
    expect(screen.dock.bottom - screen.surface.bottom).toBeCloseTo(resting, 0);
    expect(screen.timeline.bottom).toBeGreaterThanOrEqual(screen.surface.bottom);
  });

  test("keyboard down: the composer clears the home indicator without extra room", async () => {
    const screen = await layOut(0);
    const resting = composerRestingBottom({ floating: true, ios: true, bottomInset: BOTTOM_INSET });
    expect(screen.surface.bottom).toBeCloseTo(WINDOW.height - resting, 0);
    expect(resting).toBe(BOTTOM_INSET - 4);
    expect(screen.timeline.bottom).toBeCloseTo(WINDOW.height, 0);
  });

  test("mid-animation the composer follows the keyboard frame by frame", async () => {
    for (const keyboard of [20, 120, 250]) {
      const screen = await layOut(keyboard);
      const resting = WINDOW.height - (BOTTOM_INSET - 4);
      // Never below its resting place, never under the keyboard.
      expect(screen.surface.bottom).toBeCloseTo(Math.min(resting, screen.keyboardTop - 8), 0);
      await unmount?.();
      unmount = null;
    }
  });

  test("a screen above a tab bar lifts only by the part of the keyboard over it", async () => {
    const offset = 83;
    const screen = await layOut(336, offset);
    // The screen's own coordinates end `offset` above the window's bottom.
    expect(screen.surface.bottom).toBeCloseTo(screen.keyboardTop - 8, 0);
  });
});

describe("keyboardLiftMargin", () => {
  const restingBottom = 30;
  test("is zero with the keyboard down or below the screen", () => {
    expect(keyboardLiftMargin({ keyboardHeight: 0, keyboardBottomOffset: 0, restingBottom })).toBe(
      0,
    );
    expect(
      keyboardLiftMargin({ keyboardHeight: 60, keyboardBottomOffset: 83, restingBottom }),
    ).toBe(0);
  });
  test("never lowers the column while the keyboard rises past the resting padding", () => {
    expect(keyboardLiftMargin({ keyboardHeight: 10, keyboardBottomOffset: 0, restingBottom })).toBe(
      0,
    );
    expect(
      keyboardLiftMargin({ keyboardHeight: 336, keyboardBottomOffset: 0, restingBottom }),
    ).toBe(336 + 8 - restingBottom);
  });
});
