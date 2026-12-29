import { expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements. The session screen is the real one; the
 * timeline draws only its empty state, as it does for a conversation with
 * no groups.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode; accessibilityRole?: string }) {
    return createElement(tag, { "data-role": props.accessibilityRole }, props.children);
  };
}

mock.module("react-native", () => ({
  View: host("div"),
  Text: host("span"),
  ScrollView: host("div"),
  ActivityIndicator: () => createElement("progress"),
  Pressable: host("button"),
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
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    isReduceTransparencyEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// Connection marks draw SVG logos through react-native-svg's CSS-aware renderer.
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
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

const timelinePath = new URL("../src/timeline/message-timeline.tsx", import.meta.url).pathname;
mock.module(timelinePath, () => ({
  MessageTimeline: (props: { items: unknown[]; emptyState?: ReactNode }) =>
    createElement(
      "div",
      { "data-testid": "timeline" },
      props.items.length ? null : props.emptyState,
    ),
}));
const annotationsPath = new URL("../src/timeline/annotations.tsx", import.meta.url).pathname;
mock.module(annotationsPath, () => ({ AnnotationsChip: () => null, AnnotationsSheet: () => null }));
const composerPath = new URL("../src/timeline/composer.tsx", import.meta.url).pathname;
mock.module(composerPath, () => ({ SessionComposer: () => null, composerRestingBottom: () => 0 }));
const attachmentsPath = new URL("../src/timeline/message-attachments.tsx", import.meta.url)
  .pathname;
mock.module(attachmentsPath, () => ({ NativeMessageAttachments: () => null }));
const toolPicturesPath = new URL("../src/timeline/tool-pictures.tsx", import.meta.url).pathname;
mock.module(toolPicturesPath, () => ({ createToolPicturesRenderer: () => () => null }));

const { NativeSessionScreen } = await import("../src/timeline/session-screen");
const { useSessionControl } = await import("../../react/src/hooks/use-session-control");
const { useConversationSend } = await import("../../react/src/lib/conversation-send");

const client = new Proxy({} as Record<string, unknown>, {
  get(_target, key) {
    if (key === "then" || typeof key !== "string") return undefined;
    return async () => null;
  },
});

// A chat whose only call ended before anyone spoke: idle, with nothing to show.
const session = {
  id: "session-a",
  workspaceId: "workspace-a",
  status: "idle",
  activeSandboxId: null,
  effectiveControl: { state: "active", controlVersion: 1, controlEtag: "etag-1" },
};

const noop = async () => {};
function Screen(props: {
  initialLoading?: boolean;
  emptyState?: ReactNode;
  status?: "idle" | "cancelled";
  send?: (...args: unknown[]) => Promise<boolean>;
}) {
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
    sessionStatus: props.status ?? "idle",
    initialLoading: props.initialLoading ?? false,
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
      send: props.send ?? noop,
      canSend: true,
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
    renderComposer: () => null,
    ...("emptyState" in props ? { emptyState: props.emptyState } : {}),
  } as never);
}

test("an empty conversation reads as one instead of a blank screen", async () => {
  const view = await renderComponent(createElement(Screen));
  const timeline = view.container.querySelector('[data-testid="timeline"]');
  expect(timeline?.textContent).toContain("Start a conversation");
  expect(timeline?.textContent).toContain("Ask the agent to help with work in this session.");
  expect(timeline?.querySelector('[data-role="summary"]')).not.toBeNull();
  await view.unmount();
});

// A host component drawn inside the screen (here the host's empty state)
// sends through the screen's own Send, with its own model context.
function SendProbe() {
  const send = useConversationSend();
  return createElement(
    "button",
    {
      "data-probe": send ? "can-send" : "no-send",
      onClick: () => void send?.("Ship 2 orders", { modelContext: "picked: A-1, A-2" }),
    },
    "probe",
  );
}

test("a host component in the screen gets the composer's Send, and none in a cancelled chat", async () => {
  const calls: unknown[][] = [];
  const send = async (...args: unknown[]) => {
    calls.push(args);
    return true;
  };
  const open = await renderComponent(
    createElement(Screen, { emptyState: createElement(SendProbe), send }),
  );
  const button = open.container.querySelector<HTMLButtonElement>("[data-probe]")!;
  expect(button.getAttribute("data-probe")).toBe("can-send");
  button.click();
  expect(calls).toEqual([["Ship 2 orders", { modelContext: "picked: A-1, A-2" }]]);
  await open.unmount();
  const cancelled = await renderComponent(
    createElement(Screen, { emptyState: createElement(SendProbe), send, status: "cancelled" }),
  );
  expect(cancelled.container.querySelector("[data-probe]")?.getAttribute("data-probe")).toBe(
    "no-send",
  );
  await cancelled.unmount();
});

test("a host's own empty state replaces the built-in one, and null draws none", async () => {
  const own = await renderComponent(
    createElement(Screen, { emptyState: createElement("p", null, "Host start screen") }),
  );
  const ownTimeline = own.container.querySelector('[data-testid="timeline"]');
  expect(ownTimeline?.textContent).toBe("Host start screen");
  await own.unmount();
  const none = await renderComponent(createElement(Screen, { emptyState: null }));
  expect(none.container.querySelector('[data-testid="timeline"]')?.textContent).toBe("");
  await none.unmount();
});

test("a chat still loading shows the spinner, not the empty state", async () => {
  const view = await renderComponent(createElement(Screen, { initialLoading: true }));
  const timeline = view.container.querySelector('[data-testid="timeline"]');
  expect(timeline?.querySelector("progress")).not.toBeNull();
  expect(timeline?.textContent).not.toContain("Start a conversation");
  await view.unmount();
});
