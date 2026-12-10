import { afterEach, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import type { MachineView } from "@opengeni/sdk";
import type { AuthNeededItem } from "@opengeni/react/session";
import {
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";

/*
 * The native machine request card lists the person's machines as one even
 * list: the same quiet hairline between rows, never one above the first row
 * under the card's text.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins that keep a View's top border as `data-border-top`.
 */
type HostProps = {
  children?: ReactNode;
  style?: { borderTopWidth?: number } | undefined;
  accessibilityLabel?: string;
  accessibilityRole?: string;
};
function hostElement(tag: string) {
  return function Host(props: HostProps) {
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-border-top": props.style?.borderTopWidth,
      },
      props.children,
    );
  };
}
mock.module("react-native", () => {
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: hostElement("div"),
    Text: hostElement("span"),
    ScrollView: hostElement("div"),
    ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
    Pressable,
    TextInput: hostElement("input"),
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Animated: {
      View: hostElement("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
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
  default: { View: hostElement("div"), Text: hostElement("span"), ScrollView: hostElement("div") },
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
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: 0 } }),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { NativeMachineRequestCard } = await import("../src/timeline/machine-request-card");

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  const current = mounted;
  mounted = null;
  await current?.unmount();
});

const machine = (sandboxId: string, name: string, state = "online"): MachineView =>
  ({
    sandboxId,
    enrollmentId: `enrollment-${sandboxId}`,
    name,
    kind: "selfhosted",
    state,
    active: false,
    isSessionGroup: false,
    os: "macos",
    hasDisplay: true,
    scope: "workspace",
  }) as unknown as MachineView;

test("machine rows share one quiet divider, with none above the first row", async () => {
  const machines = [
    machine("mac", "Studio Mac"),
    machine("box", "Build box"),
    machine("old", "Old laptop", "offline"),
  ];
  const client = {
    listMachines: async () => ({ activeSandboxId: null, activeEpoch: 1, machines }),
    swapActiveSandbox: async () => ({ swapped: true }) as never,
    sendMessage: async () => ({}),
  };
  const item = {
    id: "notice",
    kind: "auth-needed",
    capability: { name: "Connected Machine", rationale: "Run the iOS build on a Mac." },
  } as unknown as AuthNeededItem;
  mounted = await renderComponent(
    createElement(NativeMachineRequestCard, {
      item,
      client: client as never,
      workspaceId: "workspace",
      sessionId: "session",
      chat: () => ({ blocked: null, awaitingHuman: false, extras: {} }) as never,
      fallback: null,
    }),
  );
  await flush();
  const rows = [...mounted.container.querySelectorAll("[data-border-top]")];
  expect(rows.length).toBe(3);
  expect(rows.map((row) => row.getAttribute("data-border-top"))).toEqual(["0", "1", "1"]);
});
