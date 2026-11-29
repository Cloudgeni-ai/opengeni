import { expect, mock, test } from "bun:test";
import { act, createElement, useImperativeHandle, type ReactNode, type Ref } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * The iPhone composer (12 Nov 2026) stayed one line tall while typing: it set
 * the field's height from `onContentSizeChange`, which iOS on the new
 * architecture reports only when the field's layout changes. With text, the
 * field must size itself (no fixed height) up to its maximum.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins; the text field and composer dock record their layout styles.
 */
type FieldStyle = { height?: number; minHeight?: number; maxHeight?: number };
const fieldStyles: FieldStyle[] = [];
type LayoutStyle = { width?: number; height?: number; margin?: number; gap?: number };
const viewStyles: LayoutStyle[] = [];
const buttons: { label?: string; hitSlop?: number; style: LayoutStyle }[] = [];
const textLayouts: ((event: { nativeEvent: { lines: unknown[] } }) => void)[] = [];
let fontScale = 1;
let platform: "ios" | "android" = "ios";
let keyboardMetrics: { height: number; screenY: number } | undefined;
let animatedHeight = 0;
/** Reanimated's keyboard state; 0 (UNKNOWN) until its first keyboard event. */
let animatedState = 2;
let dockBottom = 844;
let edgeToEdge = true;
let reactNativeMinor = 86;
let windowHeight = 844;
type KeyboardEventName = "keyboardDidShow" | "keyboardDidHide";
const keyboardListeners = {
  keyboardDidShow: new Set<() => void>(),
  keyboardDidHide: new Set<() => void>(),
};
function host(tag: string) {
  return function Host(props: { children?: ReactNode }) {
    return createElement(tag, null, props.children);
  };
}
type PaddingStyle = { paddingBottom?: number } | (PaddingStyle | null)[];
function findPadding(style?: PaddingStyle): number | undefined {
  if (!Array.isArray(style)) return style?.paddingBottom;
  return style.reduce<number | undefined>(
    (previous, nested) => (nested === null ? undefined : findPadding(nested)) ?? previous,
    undefined,
  );
}
function HostView(props: {
  style?: PaddingStyle & LayoutStyle;
  children?: ReactNode;
  ref?: Ref<{
    measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) => void;
  }>;
}) {
  useImperativeHandle(props.ref, () => ({
    measureInWindow: (callback) => callback(0, dockBottom - 60, 390, 60),
  }));
  if (props.style && !Array.isArray(props.style)) viewStyles.push(props.style);
  return createElement("div", { "data-padding-bottom": findPadding(props.style) }, props.children);
}
mock.module("react-native", () => ({
  View: HostView,
  Text: (props: {
    children?: ReactNode;
    onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void;
  }) => {
    if (props.onTextLayout) textLayouts.push(props.onTextLayout);
    return createElement("span", null, props.children);
  },
  ScrollView: host("div"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  FlatList: host("div"),
  Image: host("img"),
  Animated: {
    View: host("div"),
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
    hitSlop?: number;
    style?: LayoutStyle | ((state: { pressed: boolean }) => LayoutStyle);
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  }) => {
    const style = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
    buttons.push({
      ...(props.accessibilityLabel ? { label: props.accessibilityLabel } : {}),
      ...(props.hitSlop !== undefined ? { hitSlop: props.hitSlop } : {}),
      style: style ?? {},
    });
    return createElement(
      "button",
      null,
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  },
  TextInput: (props: { style: FieldStyle }) => {
    fieldStyles.push(props.style);
    return createElement("textarea");
  },
  AccessibilityInfo: {
    isReduceTransparencyEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  Keyboard: {
    metrics: () => keyboardMetrics,
    addListener: (event: KeyboardEventName, onChange: () => void) => {
      keyboardListeners[event].add(onChange);
      return { remove: () => keyboardListeners[event].delete(onChange) };
    },
  },
  NativeModules: {},
  StatusBar: { currentHeight: 24 },
  TurboModuleRegistry: { get: () => ({ getConstants: () => ({ isEdgeToEdge: edgeToEdge }) }) },
  useWindowDimensions: () => ({ width: 390, height: windowHeight, fontScale }),
  Platform: {
    get OS() {
      return platform;
    },
    get constants() {
      return { reactNativeVersion: { major: 0, minor: reactNativeMinor } };
    },
    select: (options: Record<string, unknown>) => options[platform] ?? options.default,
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
    default: nothing,
    Circle: nothing,
    Line: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: HostView, Text: host("span"), ScrollView: host("div") },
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
  useAnimatedKeyboard: () => ({
    state: { value: animatedState },
    height: { value: animatedHeight },
  }),
  useAnimatedStyle: (getStyle: () => unknown) => getStyle(),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { SessionComposer } = await import("../src/timeline/composer");

async function fieldStyle(value: string): Promise<FieldStyle> {
  fieldStyles.length = 0;
  const rendered = await renderComponent(
    createElement(SessionComposer, {
      value,
      onChangeText: () => {},
      onSend: () => {},
      canSend: value.length > 0,
      // The session screen's model pill, which gives the stacked layout.
      options: createElement("span", null, "Opus 5.5"),
    }),
  );
  const style = fieldStyles.at(-1)!;
  await rendered.unmount();
  return style;
}

test("on iOS the field sizes itself once it has text, up to six lines", async () => {
  platform = "ios";
  const typed = await fieldStyle("Can you check why\nthe Slack thread\nForgot\nFlg");
  expect(typed.height).toBeUndefined();
  expect(typed.maxHeight).toBe(16 + 6 * 22);
  // Empty, with a placeholder that fits on one line, it stays one line.
  expect((await fieldStyle("")).height).toBe(40);
});

test("Android never gets a fixed height", async () => {
  platform = "android";
  expect((await fieldStyle("")).height).toBeUndefined();
  expect((await fieldStyle("a\nb\nc")).height).toBeUndefined();
});

test("on iOS an empty field shows its whole placeholder at the largest text size", async () => {
  platform = "ios";
  fontScale = 3.12;
  fieldStyles.length = 0;
  textLayouts.length = 0;
  const rendered = await renderComponent(
    createElement(SessionComposer, {
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      canSend: false,
      options: createElement("span", null, "Opus 5.5"),
    }),
  );
  try {
    const line = Math.ceil(22 * fontScale);
    expect(fieldStyles.at(-1)!.height).toBe(16 + line);
    // The placeholder wraps to three lines at this width: the field takes all three.
    expect(textLayouts.length).toBeGreaterThan(0);
    await act(async () => textLayouts.at(-1)!({ nativeEvent: { lines: [{}, {}, {}] } }));
    expect(fieldStyles.at(-1)!.height).toBe(16 + 3 * line);
  } finally {
    await rendered.unmount();
    fontScale = 1;
  }
  // At the default size the one-line placeholder keeps the field one line tall.
  expect((await fieldStyle("")).height).toBe(40);
});

test("the composer's toolbar buttons each have a whole 44 pt touch target", async () => {
  platform = "ios";
  for (const options of [undefined, createElement("span", null, "Opus 5.5")]) {
    buttons.length = 0;
    viewStyles.length = 0;
    const rendered = await renderComponent(
      createElement(SessionComposer, {
        value: "",
        onChangeText: () => {},
        onSend: () => {},
        canSend: false,
        onAttach: () => {},
        voice: {
          available: true,
          status: "idle",
          start: () => {},
        } as never,
        ...(options ? { options } : {}),
      }),
    );
    try {
      const toolbar = buttons.filter(
        (button) => button.label === "Attach files" || button.label === "Dictate",
      );
      expect(toolbar.map((button) => button.label)).toEqual(["Attach files", "Dictate"]);
      for (const { style, hitSlop } of toolbar) {
        expect(hitSlop).toBeUndefined();
        expect(style.width).toBeGreaterThanOrEqual(44);
        expect(style.height).toBeGreaterThanOrEqual(44);
        // It takes only the visible 36 pt circle's room in the row.
        expect(style.width! + 2 * style.margin!).toBe(36);
        // Neighbours sit far enough apart that the two targets don't overlap.
        const row = viewStyles.find(
          (view) => view.gap !== undefined && view.gap >= -2 * style.margin!,
        );
        expect(row).toBeDefined();
      }
      // The visible circle is unchanged.
      expect(viewStyles.filter((view) => view.width === 36 && view.height === 36)).toHaveLength(2);
    } finally {
      await rendered.unmount();
    }
  }
});

function dock(offset = 0) {
  return createElement(SessionComposer, {
    value: "",
    onChangeText: () => {},
    onSend: () => {},
    canSend: false,
    floating: true,
    bottomInset: 24,
    keyboardBottomOffset: offset,
  });
}

function padding({ container }: Awaited<ReturnType<typeof renderComponent>>) {
  return Number(
    container.querySelector("[data-padding-bottom]")?.getAttribute("data-padding-bottom"),
  );
}

async function setKeyboard(metrics: typeof keyboardMetrics) {
  await act(async () => {
    keyboardMetrics = metrics;
    for (const onChange of keyboardListeners[metrics ? "keyboardDidShow" : "keyboardDidHide"]) {
      onChange();
    }
  });
}

test("Android ignores an old animated height after the keyboard hides between chats", async () => {
  platform = "android";
  animatedHeight = 310;
  const first = await renderComponent(dock());
  try {
    expect(padding(first)).toBe(32);
    await setKeyboard({ height: 286, screenY: 534 });
    expect(padding(first)).toBe(318);
  } finally {
    await first.unmount();
  }
  expect(keyboardListeners.keyboardDidHide.size).toBe(0);
  await setKeyboard(undefined);
  const reopened = await renderComponent(dock());
  try {
    expect(padding(reopened)).toBe(32);
    await setKeyboard({ height: 236, screenY: 584 });
    expect(padding(reopened)).toBe(268);
    await setKeyboard(undefined);
    expect(padding(reopened)).toBe(32);
  } finally {
    await reopened.unmount();
    animatedHeight = 0;
    keyboardMetrics = undefined;
  }
});

test("Android respects the bottom offset and does not lift above an already resized host", async () => {
  platform = "android";
  keyboardMetrics = { height: 286, screenY: 534 };
  const offset = await renderComponent(dock(50));
  try {
    expect(padding(offset)).toBe(268);
  } finally {
    await offset.unmount();
  }
  dockBottom = 534;
  const resized = await renderComponent(dock());
  try {
    expect(padding(resized)).toBe(32);
  } finally {
    await resized.unmount();
    dockBottom = 844;
    keyboardMetrics = undefined;
  }
});

test("Android compares the keyboard and dock in content coordinates when measurement excludes the status bar", async () => {
  platform = "android";
  windowHeight = 820;
  dockBottom = 820;
  keyboardMetrics = { height: 310, screenY: 534 };
  try {
    for (const [minor, edge] of [
      [86, false],
      [85, true],
    ] as const) {
      reactNativeMinor = minor;
      edgeToEdge = edge;
      const rendered = await renderComponent(dock());
      try {
        expect(padding(rendered)).toBe(318);
      } finally {
        await rendered.unmount();
      }
    }
  } finally {
    windowHeight = 844;
    dockBottom = 844;
    reactNativeMinor = 86;
    edgeToEdge = true;
    keyboardMetrics = undefined;
  }
});

test("iOS lifts a composer that mounts under a keyboard that is already up", async () => {
  platform = "ios";
  // Reanimated has heard no keyboard event since this composer subscribed, so
  // it reports 0; React Native already knows the keyboard is up.
  animatedState = 0;
  animatedHeight = 0;
  keyboardMetrics = { height: 336, screenY: windowHeight - 336 };
  const view = await renderComponent(dock());
  try {
    expect(padding(view)).toBe(336 + 8);
  } finally {
    await view.unmount();
  }
  // Once Reanimated reports, its animated height leads, as before.
  animatedState = 2;
  animatedHeight = 300;
  const reported = await renderComponent(dock());
  try {
    expect(padding(reported)).toBe(300 + 8);
  } finally {
    await reported.unmount();
    animatedHeight = 0;
    keyboardMetrics = undefined;
  }
  // No keyboard: the resting inset.
  animatedState = 0;
  const resting = await renderComponent(dock());
  try {
    expect(padding(resting)).toBe(20);
  } finally {
    await resting.unmount();
    animatedState = 2;
  }
});
