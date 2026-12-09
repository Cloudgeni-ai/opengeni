import { expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import type { useTurnQueue } from "@opengeni/react/session";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements. The dock under test is the real one.
 */
function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) {
    return createElement(
      tag,
      { "aria-label": props.accessibilityLabel, "data-role": props.accessibilityRole },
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
    accessibilityRole?: string;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView: host("div"),
    ActivityIndicator: () => null,
    Pressable,
    Modal: host("div"),
    KeyboardAvoidingView: host("div"),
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
    FlatList: host("div"),
    Image: host("img"),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    TextInput: host("input"),
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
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
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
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

type TurnQueue = ReturnType<typeof useTurnQueue>;
const { QueueDock } = await import("../src/timeline/queue-dock");

function steerQueue(overrides: Partial<TurnQueue>): TurnQueue {
  return {
    snapshot: null,
    queue: [],
    pendingInputs: [],
    pendingInputAttachment: null,
    activePersonalConnections: [],
    effectiveControl: null,
    stoppingPreviousAttempt: false,
    loading: false,
    error: null,
    refresh: async () => {},
    moveTurn: async () => true,
    editTurn: async () => null,
    steerTurn: async () => true,
    removeTurn: async () => true,
    pendingByTurn: {},
    mutationFor: () => null,
    mutating: false,
    mutationError: null,
    clearMutationError: () => {},
    ...overrides,
  } as TurnQueue;
}

test("a waiting Steer shows nothing in the queue dock, only a failed action, and no Send now", async () => {
  const steer = {
    id: "steer-1",
    version: 2,
    status: "queued",
    prompt: "What is the status?",
    metadata: { delivery: "steer" },
  } as unknown as TurnQueue["queue"][number];
  const quiet = await renderComponent(<QueueDock queue={steerQueue({ queue: [steer] })} />);
  // The Steer is already a message in the timeline; the dock adds nothing.
  expect(quiet.container.textContent).toBe("");
  await quiet.unmount();

  const view = await renderComponent(
    <QueueDock
      queue={steerQueue({
        queue: [steer],
        mutationError: new Error("The message could not be sent."),
      })}
    />,
  );
  const buttons = [...view.container.querySelectorAll("button")];
  expect(buttons.every((button) => button.getAttribute("data-role") === "alert")).toBe(true);
  expect(view.container.textContent).not.toContain("Send now");
  const alert = view.container.querySelector('[data-role="alert"]');
  expect(alert?.textContent).toBe("The message could not be sent.");
  await view.unmount();
});

test("a local composer cannot check a waiting prompt out into the server draft", async () => {
  const turn = {
    id: "turn-1",
    version: 1,
    status: "queued",
    prompt: "First follow-up",
    metadata: { delivery: "send" },
    resources: [],
  } as unknown as TurnQueue["queue"][number];
  const queue = steerQueue({ queue: [turn] });
  const draftActions = { draftRevision: 0, hasDraftContent: () => false, applyDraft: () => {} };
  for (const draftPersistence of ["durable", "local"] as const) {
    const view = await renderComponent(
      <QueueDock queue={queue} composer={{ ...draftActions, draftPersistence }} />,
    );
    try {
      expect(view.container.querySelector('[aria-label="Edit queued prompt 1"]') !== null).toBe(
        draftPersistence === "durable",
      );
      expect(view.container.querySelector('[aria-label="Steer queued prompt 1"]')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  }
});

test("one Send: waiting messages without Queue or Steer words and no Steer actions", async () => {
  const { SingleSendWording } = await import("@opengeni/react/messages");
  const waiting = (id: string, prompt: string) =>
    ({
      id,
      version: 1,
      status: "queued",
      prompt,
      metadata: { delivery: "send" },
    }) as unknown as TurnQueue["queue"][number];
  const turns = [waiting("turn-1", "First follow-up"), waiting("turn-2", "Second follow-up")];
  const words = (root: HTMLElement) =>
    [
      root.textContent ?? "",
      ...[...root.querySelectorAll("[aria-label]")].map((node) => node.getAttribute("aria-label")),
    ].join(" ");

  const single = await renderComponent(
    <SingleSendWording>
      <QueueDock queue={steerQueue({ queue: turns })} singleSend />
    </SingleSendWording>,
  );
  expect(single.container.textContent).toContain("2\u00a0waiting");
  expect(single.container.textContent).toContain("First follow-up");
  expect(words(single.container)).not.toMatch(/queue|steer/i);
  await single.unmount();

  // Without one Send the dock still offers Steer.
  const choice = await renderComponent(<QueueDock queue={steerQueue({ queue: turns })} />);
  expect(choice.container.textContent).toContain("2\u00a0queued");
  expect(words(choice.container)).toMatch(/steer/i);
  await choice.unmount();
});
