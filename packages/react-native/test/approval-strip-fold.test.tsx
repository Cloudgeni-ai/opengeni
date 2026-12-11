import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import type { ToolActionReview } from "@opengeni/sdk";
import type { PendingApproval } from "@opengeni/react/session";
import { actRun, flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bendik (30 Nov 2026): a waiting approval card took most of the screen and
 * could not be put away, so the conversation it was about could not be read.
 * The pinned strip now folds into a one-line bar (title, status, chevron) from
 * a chevron or a downward drag on its header, unfolds from a tap or an upward
 * drag on the bar, never disappears while a request waits, and arrives
 * unfolded for a request not seen before.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins, and PanResponder hands back its config so the test can drive it.
 */
type Gesture = { dx: number; dy: number; vx: number; vy: number };
type HostProps = {
  children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
  accessibilityLabel?: string;
  onPress?: () => void;
  onPanResponderRelease?: (event: unknown, gesture: Gesture) => void;
  onMoveShouldSetPanResponderCapture?: (event: unknown, gesture: Gesture) => boolean;
} & Record<string, unknown>;

const buttons = new Map<string, HostProps>();
let drags: HostProps[] = [];
function host(kind: "view" | "text" | "button") {
  return function Host(props: HostProps) {
    if (kind === "button" && props.accessibilityLabel) buttons.set(props.accessibilityLabel, props);
    if (kind === "view" && props.onPanResponderRelease) drags.push(props);
    return createElement(
      kind === "text" ? "span" : "div",
      { "data-kind": kind, "aria-label": props.accessibilityLabel },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  };
}
function HostScrollView(props: HostProps) {
  return createElement("div", { "data-kind": "scroll" }, props.children as ReactNode);
}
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
  ActivityIndicator: () => null,
  Animated: {
    View: host("view"),
    Value: function AnimatedValue() {},
    timing: () => ({ start: () => {} }),
  },
  Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
  PanResponder: { create: (config: Record<string, unknown>) => ({ panHandlers: config }) },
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
  Keyboard: { metrics: () => undefined, addListener: () => ({ remove: () => {} }) },
  NativeModules: {},
  StatusBar: { currentHeight: 0 },
  TurboModuleRegistry: { get: () => null },
  useWindowDimensions: () => ({ width: 393, height: 852, fontScale: 1 }),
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
  useAnimatedStyle: (getStyle: () => unknown) => getStyle(),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();
const { ApprovalStrip } = await import("../src/timeline/decisions");

function approval(id: string): PendingApproval {
  return {
    id,
    name: "mail__send_message",
    arguments: { to: "someone@example.test" },
    display: { toolName: "send_message", title: "Send Message" },
  } as PendingApproval;
}

function review(id: string): ToolActionReview {
  return {
    version: 1,
    id,
    actionDigest: "",
    revision: "host",
    status: "pending",
    title: "Send this message?",
    consequence: "The message is sent from your account.",
    effects: [],
    fields: Array.from({ length: 12 }, (_, index) => ({
      path: `/field${index}`,
      label: `Field ${index + 1}`,
      preview: "A long value",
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

let unmount: (() => Promise<void>) | null = null;
let container: HTMLElement | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  container = null;
  buttons.clear();
  drags = [];
});

/** Whether a control with this label is on screen now. */
function shown(label: string) {
  return [...(container?.querySelectorAll('[data-kind="button"]') ?? [])].some(
    (node) => node.getAttribute("aria-label") === label,
  );
}

const BAR = "Send this message?, Approval needed";

function strip(approvals: PendingApproval[], changes: boolean[] = []) {
  return createElement(ApprovalStrip, {
    approvals,
    onDecide: async () => {},
    loadReview: async (entry: PendingApproval) => review(entry.id),
    onCollapsedChange: (next: boolean) => changes.push(next),
  });
}

async function render(node: ReactNode) {
  const rendered = await renderComponent(node);
  unmount = rendered.unmount;
  container = rendered.container;
  await flush();
  return rendered;
}

/** Re-render, collecting the hosts afresh. */
async function again(rendered: { rerender: (node: ReactNode) => Promise<void> }, node: ReactNode) {
  drags = [];
  await rendered.rerender(node);
  await flush();
}

async function press(label: string) {
  const button = buttons.get(label);
  if (!shown(label) || !button?.onPress) throw new Error(`no button ${label}`);
  await actRun(() => button.onPress!());
  await flush();
}

/** Drives the last drag surface rendered with a vertical drag of `dy` points. */
async function drag(dy: number) {
  const surface = drags.at(-1);
  if (!surface) throw new Error("no drag surface");
  const gesture = { dx: 0, dy, vx: 0, vy: 0 };
  const claims = surface.onMoveShouldSetPanResponderCapture?.({}, gesture) ?? false;
  if (claims) await actRun(() => surface.onPanResponderRelease!({}, gesture));
  await flush();
  return claims;
}

describe("pinned approval strip folding", () => {
  test("arrives unfolded, folds into a one-line bar from its chevron, and unfolds on a tap", async () => {
    const changes: boolean[] = [];
    await render(strip([approval("a")], changes));
    expect(shown("Send")).toBe(true);
    expect(shown(BAR)).toBe(false);

    await press("Hide request");
    // The bar says what waits; the review and its buttons are put away.
    expect(shown(BAR)).toBe(true);
    expect(shown("Send")).toBe(false);
    expect(changes).toEqual([true]);

    await press(BAR);
    expect(shown("Send")).toBe(true);
    expect(changes).toEqual([true, false]);
  });

  test("a downward drag on the header folds it; an upward drag on the bar unfolds it", async () => {
    const rendered = await render(strip([approval("a")]));
    // A small or upward drag on the card leaves it alone.
    expect(await drag(4)).toBe(false);
    expect(await drag(-40)).toBe(false);
    await again(rendered, strip([approval("a")]));
    expect(await drag(40)).toBe(true);
    expect(shown(BAR)).toBe(true);
    // Downward on the bar does nothing; upward unfolds.
    expect(await drag(40)).toBe(false);
    await again(rendered, strip([approval("a")]));
    expect(shown(BAR)).toBe(true);
    expect(await drag(-40)).toBe(true);
    expect(shown("Send")).toBe(true);
  });

  test("the folded bar stays while a request waits, and a new request unfolds it", async () => {
    const rendered = await render(strip([approval("a")]));
    await press("Hide request");
    await again(rendered, strip([approval("a")]));
    expect(shown(BAR)).toBe(true);

    await again(rendered, strip([approval("a"), approval("b")]));
    // Something new arrived: it is never hidden.
    expect(shown(BAR)).toBe(false);
    expect(shown("Hide request")).toBe(true);
    await press("Hide request");
    // The count and its word do not break apart.
    expect(shown("Send this message?, 2\u00a0waiting")).toBe(true);
  });

  test("a host can hold the fold state", async () => {
    const changes: boolean[] = [];
    await render(
      createElement(ApprovalStrip, {
        approvals: [approval("a")],
        collapsed: true,
        onDecide: async () => {},
        loadReview: async (entry: PendingApproval) => review(entry.id),
        onCollapsedChange: (next: boolean) => changes.push(next),
      }),
    );
    expect(shown(BAR)).toBe(true);
    await press(BAR);
    expect(changes).toEqual([false]);
    // Controlled: it stays folded until the host says otherwise.
    expect(shown(BAR)).toBe(true);
  });
});
