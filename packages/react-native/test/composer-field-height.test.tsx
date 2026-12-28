import { expect, mock, test } from "bun:test";
import { act, createElement, useImperativeHandle, type ReactNode, type Ref } from "react";
import Yoga, { Edge, Errata, Gutter } from "yoga-layout";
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
/** The native placeholder and accessibility hint each render gave the field. */
const fieldPrompts: { placeholder?: string | undefined; hint?: string | undefined }[] = [];
type LayoutStyle = { width?: number; height?: number; margin?: number; gap?: number };
const viewStyles: LayoutStyle[] = [];
type DockStyle = LayoutStyle & { paddingTop?: number; paddingHorizontal?: number };
type LayoutEvent = { nativeEvent: { layout: { height: number } } };
/** Every view's flattened style and layout callback, in render order. */
const layoutViews: { style: DockStyle; onLayout?: ((event: LayoutEvent) => void) | undefined }[] =
  [];
function flatten(style: unknown): DockStyle {
  if (!Array.isArray(style)) return (style as DockStyle | null | undefined) ?? {};
  return Object.assign({}, ...style.map(flatten));
}
const buttons: { label?: string; hitSlop?: number; style: LayoutStyle }[] = [];
const textLayouts: ((event: { nativeEvent: { lines: unknown[] } }) => void)[] = [];
let fontScale = 1;
let platform: "ios" | "android" = "ios";
let keyboardMetrics: { height: number; screenY: number } | undefined;
let animatedHeight = 0;
/** Reanimated's keyboard state; 0 (UNKNOWN) until its first keyboard event. */
let animatedState = 2;
let dockBottom = 844;
/** What a view reports when measured before the first paint. */
let unpaintedHeight = 0;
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
type PaddingStyle = { paddingBottom?: number; marginBottom?: number } | (PaddingStyle | null)[];
function findPadding(
  style?: PaddingStyle,
  key: "paddingBottom" | "marginBottom" = "paddingBottom",
): number | undefined {
  if (!Array.isArray(style)) return style?.[key];
  return style.reduce<number | undefined>(
    (previous, nested) => (nested === null ? undefined : findPadding(nested, key)) ?? previous,
    undefined,
  );
}
function HostView(props: {
  style?: PaddingStyle & LayoutStyle;
  onLayout?: (event: LayoutEvent) => void;
  children?: ReactNode;
  ref?: Ref<{
    measure: (callback: (x: number, y: number, w: number, h: number) => void) => void;
    measureInWindow: (callback: (x: number, y: number, w: number, h: number) => void) => void;
  }>;
}) {
  useImperativeHandle(props.ref, () => ({
    measure: (callback) => callback(0, 0, 390, unpaintedHeight),
    measureInWindow: (callback) => callback(0, dockBottom - 60, 390, 60),
  }));
  if (props.style && !Array.isArray(props.style)) viewStyles.push(props.style);
  layoutViews.push({ style: flatten(props.style), onLayout: props.onLayout });
  return createElement(
    "div",
    {
      "data-padding-bottom": findPadding(props.style),
      "data-margin-bottom": findPadding(props.style, "marginBottom"),
    },
    props.children,
  );
}
mock.module("react-native", () => ({
  View: HostView,
  Text: (props: {
    children?: ReactNode;
    testID?: string;
    numberOfLines?: number;
    onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void;
  }) => {
    if (props.onTextLayout) textLayouts.push(props.onTextLayout);
    return createElement(
      "span",
      {
        "data-testid": props.testID,
        "data-lines": props.numberOfLines,
      },
      props.children,
    );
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
  TextInput: (props: { style: FieldStyle; placeholder?: string; accessibilityHint?: string }) => {
    fieldStyles.push(props.style);
    fieldPrompts.push({ placeholder: props.placeholder, hint: props.accessibilityHint });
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

const { SessionComposer, composerAboveEmpty, composerDockRoom } =
  await import("../src/timeline/composer");
const { KeyboardLiftColumn, NativeKeyboardFrameProvider, keyboardLiftPadding } =
  await import("../src/timeline/keyboard-frame");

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

test("at the largest text size on an iPhone SE an idle field stays one line, its prompt cut short", async () => {
  // AX5 on an iPhone SE: the prompt wrapped to several 69 pt lines, and the
  // idle composer took most of the screen. It is one line plus the toolbar.
  for (const os of ["ios", "android"] as const) {
    platform = os;
    fontScale = 3.12;
    windowHeight = 667;
    fieldStyles.length = 0;
    fieldPrompts.length = 0;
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
      const prompt = () => rendered.container.querySelector('[data-testid="composer-prompt"]');
      // Before the prompt is measured, the field's own placeholder shows.
      expect(prompt()).toBeNull();
      expect(fieldPrompts.at(-1)!.placeholder).toBeTruthy();
      // The prompt wraps to three lines at this width...
      expect(textLayouts.length).toBeGreaterThan(0);
      await act(async () => textLayouts.at(-1)!({ nativeEvent: { lines: [{}, {}, {}] } }));
      // ...but the field stays one line tall (iOS pins it; Android sizes it to
      // its now-empty placeholder)...
      if (os === "ios") expect(fieldStyles.at(-1)!.height).toBe(16 + line);
      else expect(fieldStyles.at(-1)!.height).toBeUndefined();
      // ...and shows the prompt on one line, with the field's placeholder moved
      // to its accessibility hint so a screen reader still reads it.
      const shown = fieldPrompts.at(-1)!;
      expect(shown.placeholder).toBeUndefined();
      expect(shown.hint).toBeTruthy();
      expect(prompt()).not.toBeNull();
      expect(prompt()!.getAttribute("data-lines")).toBe("1");
      expect(prompt()!.textContent).toBe(shown.hint!);
      // Typing, it may grow to two lines here (a third of the screen), then scrolls.
      expect(fieldStyles.at(-1)!.maxHeight).toBe(16 + 2 * line);
      expect(fieldStyles.at(-1)!.maxHeight).toBeLessThanOrEqual(667 / 3);
    } finally {
      await rendered.unmount();
      fontScale = 1;
      windowHeight = 844;
      platform = "ios";
    }
  }
  // At the default size the one-line placeholder is the field's own, as before.
  fieldPrompts.length = 0;
  expect((await fieldStyle("")).height).toBe(40);
  expect(fieldPrompts.at(-1)!.placeholder).toBeTruthy();
  expect(fieldPrompts.at(-1)!.hint).toBeUndefined();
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

test("at the largest text size the toolbar buttons grow with the text, up to 1.5 times", async () => {
  platform = "ios";
  const circles = async (scale: number) => {
    fontScale = scale;
    buttons.length = 0;
    viewStyles.length = 0;
    const rendered = await renderComponent(
      createElement(SessionComposer, {
        value: "",
        onChangeText: () => {},
        onSend: () => {},
        canSend: false,
        onAttach: () => {},
        voice: { available: true, status: "idle", start: () => {} } as never,
      }),
    );
    try {
      const toolbar = buttons.filter(
        (button) => button.label === "Attach files" || button.label === "Dictate",
      );
      return toolbar.map(({ style }) => ({
        target: style.width,
        room: style.width! + 2 * style.margin!,
      }));
    } finally {
      await rendered.unmount();
      fontScale = 1;
    }
  };
  // The default size is unchanged: a 44 pt target around a 36 pt circle.
  expect(await circles(1)).toEqual([
    { target: 44, room: 36 },
    { target: 44, room: 36 },
  ]);
  // At AX5 (about 3.1×) the circle stops at 1.5 times: 54 pt, its own target.
  expect(await circles(3.12)).toEqual([
    { target: 54, room: 54 },
    { target: 54, room: 54 },
  ]);
});

test("the composer's round send, call and dictation buttons each have a whole 44 pt target", async () => {
  platform = "ios";
  const voice = {
    available: true,
    status: "recording",
    durationSeconds: 3,
    maxDurationSeconds: null,
    start: () => {},
    stop: () => {},
    cancel: () => {},
  };
  const cases = [
    // Send, with text typed.
    { value: "Hello", canSend: true, circle: 34, labels: ["Send message"] },
    // Pause, while the agent runs.
    {
      value: "",
      canSend: false,
      running: true,
      onPause: () => {},
      circle: 34,
      labels: ["Pause this workstream"],
    },
    // Call (realtime voice), on an idle empty composer.
    {
      value: "",
      canSend: false,
      call: { onPress: () => {} },
      circle: 34,
      labels: ["Start a call"],
    },
    // The dictation strip: Cancel (36 pt circle) and Done (34 pt).
    {
      value: "",
      canSend: false,
      voice,
      circle: 0,
      labels: ["Cancel dictation", "Done, add to message"],
    },
  ];
  for (const { circle, labels, ...props } of cases) {
    buttons.length = 0;
    viewStyles.length = 0;
    const rendered = await renderComponent(
      createElement(SessionComposer, {
        onChangeText: () => {},
        onSend: () => {},
        ...props,
      } as never),
    );
    try {
      // (The dictation strip renders twice as its level meter starts.)
      expect([...new Set(buttons.map((button) => button.label))]).toEqual(labels);
      for (const { style, hitSlop } of buttons) {
        // The pressable itself is the whole target (and accessibility frame)...
        expect(hitSlop).toBeUndefined();
        expect(style.width).toBe(44);
        expect(style.height).toBe(44);
        // ...and takes only its visible circle's room, so the layout is unchanged.
        const room = style.width! + 2 * style.margin!;
        expect(circle === 0 ? [34, 36] : [circle]).toContain(room);
        expect(viewStyles.some((view) => view.width === room && view.height === room)).toBe(true);
      }
    } finally {
      await rendered.unmount();
    }
  }
});

test("on Android every composer control's hit frame is a whole 48 dp, 8 dp from its neighbours", async () => {
  platform = "android";
  const { ComposerPill } = await import("../src/timeline/composer");
  const voice = {
    available: true,
    status: "recording",
    durationSeconds: 3,
    maxDurationSeconds: null,
    start: () => {},
    stop: () => {},
    cancel: () => {},
  };
  const cases = [
    // Attach, dictate and send, with a model pill (the thinking level) beside them.
    {
      value: "Hello",
      canSend: true,
      onAttach: () => {},
      voice: { available: true, status: "idle", start: () => {} },
      options: createElement(ComposerPill, {
        label: "Opus 5.5",
        detail: "High",
        onPress: () => {},
      }),
      labels: ["Attach files", "Dictate", "Send message"],
    },
    // Call, on an idle empty composer.
    { value: "", canSend: false, call: { onPress: () => {} }, labels: ["Start a call"] },
    // The dictation strip.
    { value: "", canSend: false, voice, labels: ["Cancel dictation", "Done, add to message"] },
  ];
  try {
    for (const { labels, ...props } of cases) {
      buttons.length = 0;
      viewStyles.length = 0;
      fieldStyles.length = 0;
      const rendered = await renderComponent(
        createElement(SessionComposer, {
          onChangeText: () => {},
          onSend: () => {},
          ...props,
        } as never),
      );
      try {
        for (const label of labels) {
          const button = buttons.find((candidate) => candidate.label === label);
          expect(button).toBeDefined();
          // The pressable is the whole 48 dp frame, centred on its circle...
          expect(button!.hitSlop).toBeUndefined();
          expect(button!.style.width).toBe(48);
          expect(button!.style.height).toBe(48);
          // ...and takes that whole room, so the row's gaps separate the frames.
          expect(button!.style.margin ?? 0).toBe(0);
        }
        // Every row between controls keeps 8 dp between their frames.
        const rows = viewStyles.filter(
          (view) =>
            (view as { flexDirection?: string }).flexDirection === "row" && view.gap !== undefined,
        );
        if (labels.length > 1) expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) expect(row.gap).toBeGreaterThanOrEqual(8);
        if (props.options) {
          // The model pill (the thinking level) is a whole 48 dp tall too.
          expect(
            buttons.some((button) => (button.style as { minHeight?: number }).minHeight === 48),
          ).toBe(true);
        }
        // The text field is a whole target as well.
        if (fieldStyles.length > 0) {
          expect(fieldStyles.at(-1)!.minHeight).toBeGreaterThanOrEqual(48);
        }
      } finally {
        await rendered.unmount();
      }
    }
  } finally {
    platform = "ios";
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

function margin({ container }: Awaited<ReturnType<typeof renderComponent>>) {
  return Number(
    container.querySelector("[data-margin-bottom]")?.getAttribute("data-margin-bottom"),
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

/*
 * Bendik (30 Nov 2026, IMG_9277): swiping the keyboard away left the composer
 * floating mid-screen. On iOS 26 Reanimated's keyboard observer reports only
 * where the keyboard ends up, so during an interactive dismissal its height
 * stays at the open keyboard's. With a host's live frame (keyboard-controller
 * in the app), the dock and the conversation's room follow every frame.
 */
test("iOS follows a host's live keyboard frame through an interactive dismissal", async () => {
  platform = "ios";
  // What Reanimated keeps reporting while the keyboard is dragged down.
  animatedState = 2;
  animatedHeight = 336;
  const frame = { height: { value: 336 } };
  try {
    // The keyboard follows the finger down, frame by frame, then is gone.
    for (const [height, expected] of [
      [336, 344],
      [250, 258],
      [120, 128],
      [0, 20],
    ] as const) {
      frame.height.value = height;
      const view = await renderComponent(
        <NativeKeyboardFrameProvider value={frame as never}>{dock()}</NativeKeyboardFrameProvider>,
      );
      try {
        expect(padding(view)).toBe(expected);
      } finally {
        await view.unmount();
      }
    }
  } finally {
    animatedHeight = 0;
  }
});

test("the conversation's room ends at the live keyboard, less what the composer already clears", async () => {
  expect(
    keyboardLiftPadding({ keyboardHeight: 0, keyboardBottomOffset: 0, restingBottom: 20 }),
  ).toBe(20);
  expect(
    keyboardLiftPadding({ keyboardHeight: 336, keyboardBottomOffset: 0, restingBottom: 20 }),
  ).toBe(344);
  // A keyboard that stays below a tab bar the container already clears lifts nothing.
  expect(
    keyboardLiftPadding({ keyboardHeight: 40, keyboardBottomOffset: 83, restingBottom: 20 }),
  ).toBe(20);
  const frame = { height: { value: 336 } };
  for (const [height, expected] of [
    [336, 324],
    [180, 168],
    [0, 0],
  ] as const) {
    frame.height.value = height;
    const view = await renderComponent(
      createElement(KeyboardLiftColumn, {
        frame: frame as never,
        restingBottom: 20,
        keyboardBottomOffset: 0,
        style: { flex: 1 },
      }),
    );
    try {
      // The column's own box ends there (a margin): the composer floats at its
      // bottom edge with absolute insets, which padding would leave behind
      // the keyboard.
      expect(margin(view)).toBe(expected);
      expect(padding(view)).toBeNaN();
    } finally {
      await view.unmount();
    }
  }
  // Without a live frame the room is a plain view, as before.
  const plain = await renderComponent(
    createElement(KeyboardLiftColumn, {
      frame: null,
      restingBottom: 20,
      keyboardBottomOffset: 0,
      style: { flex: 1 },
    }),
  );
  try {
    expect(padding(plain)).toBeNaN();
    expect(margin(plain)).toBeNaN();
  } finally {
    await plain.unmount();
  }
});

test("an `above` that renders nothing takes no room: the dock starts at the surface", async () => {
  // The session screen always passes its queue and approvals; with neither,
  // the floating chips sit 8pt above the surface, over nothing opaque.
  platform = "ios";
  keyboardMetrics = undefined;
  layoutViews.length = 0;
  const Nothing = () => null;
  const view = await renderComponent(
    createElement(SessionComposer, {
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      canSend: false,
      floating: true,
      above: createElement(Nothing),
    }),
  );
  const latest = (
    match: (style: DockStyle & { flexShrink?: number; minHeight?: number }) => boolean,
  ) => layoutViews.findLast((entry) => match(entry.style))!;
  const dockStyle = () => latest((style) => style.paddingHorizontal === 12).style;
  const above = () => latest((style) => style.flexShrink === 1 && style.minHeight === 0);
  try {
    const room = () => [dockStyle().paddingTop, dockStyle().gap];
    const lay = (height: number) =>
      act(async () => above().onLayout!({ nativeEvent: { layout: { height } } }));
    // Empty is the usual case, so it starts empty: nothing moves on open.
    expect(room()).toEqual([0, 0]);
    await lay(0);
    expect(room()).toEqual([0, 0]);
    // Something shows above it (a queued message): the room comes back.
    await lay(40);
    expect(room()).toEqual([6, 8]);
    await lay(0);
    expect(room()).toEqual([0, 0]);
    // The keyboard squeezes the queue: given back no more than the 14pt it
    // would cost, it stays empty instead of flipping back and forth.
    await lay(10);
    expect(room()).toEqual([0, 0]);
    await lay(14);
    expect(room()).toEqual([0, 0]);
    // Rounded to physical pixels at fractional display scales (2.625×, 2.75×).
    await lay(14.09524);
    expect(room()).toEqual([0, 0]);
    await lay(14.18182);
    expect(room()).toEqual([0, 0]);
    // Room for real content again: the room comes back.
    await lay(40);
    expect(room()).toEqual([6, 8]);
  } finally {
    await view.unmount();
  }
  // No `above` at all (the home screen): the dock keeps its top padding.
  layoutViews.length = 0;
  const home = await renderComponent(
    createElement(SessionComposer, {
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      canSend: false,
      floating: true,
    }),
  );
  try {
    expect(dockStyle().paddingTop).toBe(6);
  } finally {
    await home.unmount();
  }
});

test("a chat opened on a waiting approval has the dock's room before its first paint", async () => {
  // `onLayout` comes after a paint: the card would show, then move.
  platform = "ios";
  layoutViews.length = 0;
  unpaintedHeight = 180;
  const view = await renderComponent(
    createElement(SessionComposer, {
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      canSend: false,
      floating: true,
      above: createElement("div"),
    }),
  );
  try {
    const { style } = layoutViews.findLast((entry) => entry.style.paddingHorizontal === 12)!;
    expect([style.paddingTop, style.gap]).toEqual([6, 8]);
  } finally {
    unpaintedHeight = 0;
    await view.unmount();
  }
});

test("a queue squeezed by the keyboard settles: the dock never flips its room back and forth", () => {
  // Yoga with the dock's styles, as Fabric lays it out: a capped floating
  // dock, its keyboard padding, the shrinkable `above` slot holding a 32pt
  // queue, and the surface. Each pass feeds the slot's laid-out height back
  // into the composer's decision, as `onLayout` does on a device.
  function slotHeights(scale: number, cap: number) {
    const config = Yoga.Config.create();
    config.setErrata(Errata.Classic);
    config.setPointScaleFactor(scale);
    let empty = true;
    const heights: number[] = [];
    for (let pass = 0; pass < 8; pass += 1) {
      const room = composerDockRoom(empty);
      const dockNode = Yoga.Node.create(config);
      dockNode.setMaxHeight(cap);
      dockNode.setPadding(Edge.Bottom, 90);
      dockNode.setPadding(Edge.Top, room.paddingTop);
      dockNode.setGap(Gutter.All, room.gap);
      const slot = Yoga.Node.create(config);
      slot.setFlexShrink(1);
      slot.setMinHeight(0);
      const queue = Yoga.Node.create(config);
      queue.setHeight(32);
      slot.insertChild(queue, 0);
      const surface = Yoga.Node.create(config);
      surface.setHeight(70);
      dockNode.insertChild(slot, 0);
      dockNode.insertChild(surface, 1);
      dockNode.calculateLayout(390, undefined);
      const height = slot.getComputedHeight();
      dockNode.freeRecursive();
      heights.push(height);
      empty = composerAboveEmpty(empty, height);
    }
    config.free();
    return heights;
  }
  for (const scale of [1, 2, 2.625, 2.75, 3]) {
    // 10 to 40pt left over the surface, across the 14pt boundary.
    for (const cap of [170, 174, 174.5, 175, 176, 200]) {
      const heights = slotHeights(scale, cap);
      // Settled within two passes: every later pass lays out the same.
      expect(new Set(heights.slice(2)).size).toBe(1);
    }
  }
});
