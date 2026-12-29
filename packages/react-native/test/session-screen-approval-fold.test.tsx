import { expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { actRun, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements. The session screen and its approval strip are
 * the real ones; the timeline only reports the reader's scroll.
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
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      isReduceTransparencyEnabled: async () => false,
      addEventListener: () => ({ remove: () => {} }),
    },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});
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

/*
 * Bendik (30 Nov 2026): a waiting approval covered the conversation he needed
 * to read to decide it. It arrives unfolded, and scrolling the conversation
 * folds it into its one-line bar, which stays until it is answered.
 */
const timelinePath = new URL("../src/timeline/message-timeline.tsx", import.meta.url).pathname;
let readerScrollStart: (() => void) | undefined;
mock.module(timelinePath, () => ({
  MessageTimeline: (props: { trailing?: ReactNode; onReaderScrollStart?: () => void }) => {
    readerScrollStart = props.onReaderScrollStart;
    return createElement("div", { "data-testid": "timeline" }, props.trailing);
  },
}));
const annotationsPath = new URL("../src/timeline/annotations.tsx", import.meta.url).pathname;
mock.module(annotationsPath, () => ({
  AnnotationsChip: () => null,
  AnnotationsSheet: () => null,
}));

const composerPath = new URL("../src/timeline/composer.tsx", import.meta.url).pathname;
mock.module(composerPath, () => ({ SessionComposer: () => null, composerRestingBottom: () => 0 }));
const attachmentsPath = new URL("../src/timeline/message-attachments.tsx", import.meta.url)
  .pathname;
mock.module(attachmentsPath, () => ({ NativeMessageAttachments: () => null }));
const toolPicturesPath = new URL("../src/timeline/tool-pictures.tsx", import.meta.url).pathname;
mock.module(toolPicturesPath, () => ({ createToolPicturesRenderer: () => () => null }));

const { NativeSessionScreen } = await import("../src/timeline/session-screen");
const { flush } = await import("../../react/test/render-hook");

const session = {
  id: "session-a",
  workspaceId: "workspace-a",
  status: "requires_action",
  activeSandboxId: null,
  effectiveControl: { state: "active", controlVersion: 4, controlEtag: "etag-4" },
};
const client = new Proxy({} as Record<string, unknown>, {
  get(_target, key) {
    if (key === "then" || typeof key !== "string") return undefined;
    return async () => null;
  },
});
const noop = async () => {};
const approval = {
  id: "approval-a",
  name: "mail__send_message",
  arguments: { to: "someone@example.test" },
  display: { toolName: "send_message", title: "Send Message" },
};

function Screen({ approve = noop, ...screen }: { approve?: unknown } & Record<string, unknown>) {
  const controller = {
    sessionId: "session-a",
    workspaceId: "workspace-a",
    client,
    session: { session, refresh: noop, loading: false, error: null },
    events: [],
    timeline: [],
    timelineGroups: [],
    connectionState: "live",
    sessionStatus: "requires_action",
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
    approvals: [approval],
    control: { approve, reject: noop },
    humanInput: { requests: [], respondingRequestId: null, respond: noop },
    goal: { goal: null },
    lineage: { lineage: null },
    active: true,
    admissionBlocked: false,
    displayStatus: "requires_action",
    runActive: false,
    error: null,
    refresh: noop,
  };
  return createElement(NativeSessionScreen, {
    controller: controller as never,
    renderComposer: (props: { above?: ReactNode }) =>
      createElement("div", { "data-testid": "composer" }, props.above),
    ...screen,
  } as never);
}

test("scrolling the conversation folds a waiting approval into a bar that stays", async () => {
  const view = await renderComponent(createElement(Screen));
  await flush();
  const button = (label: string) =>
    view.container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  // It arrives unfolded, with its decision in reach.
  expect(button("Hide request")).not.toBeNull();
  expect(button("Decline")).not.toBeNull();
  await actRun(() => readerScrollStart?.());
  await flush();
  expect(button("Hide request")).toBeNull();
  expect(button("Decline")).toBeNull();
  const bar = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((each) =>
    each.getAttribute("aria-label")?.endsWith(", Approval needed"),
  );
  expect(bar).toBeDefined();
  // A tap on the bar brings it back.
  await actRun(() => bar!.click());
  await flush();
  expect(button("Decline")).not.toBeNull();
  await view.unmount();
});

test("approving with the chat's own sign-in browser asks Google first, then approves", async () => {
  const calls: string[] = [];
  const attempt = (revision: number, overrides: object) => ({
    id: "attempt-1",
    workspaceId: "workspace-a",
    providerId: "gmail",
    ownership: "personal",
    revision,
    state: "authorizing",
    nextAction: { type: "authorize", url: "https://accounts.google.com/consent" },
    expiresAt: "2030-01-01T00:00:00.000Z",
    ...overrides,
  });
  let allowed = false;
  const connected: Record<string, unknown> = {
    getClientConfig: async () => ({ chatConnections: true }),
    getToolActionReview: async () => ({
      version: 1,
      id: "approval-a",
      status: "pending",
      title: "Send email",
      approveLabel: "Send email",
      availableActions: ["approve", "reject"],
      effects: [],
      fields: [],
      moreFields: 0,
      reason: "",
      accessNeeded: {
        connectionId: "conn-1",
        providerDomain: "gmailmcp.googleapis.com",
        scopes: ["https://www.googleapis.com/auth/gmail.compose"],
      },
    }),
    connectTransport: () => ({
      accounts: async () => [{ id: "conn-1", providerId: "gmail", ownership: "personal" }],
      pending: async () => [],
      begin: async () =>
        attempt(1, {
          state: "credential_input",
          nextAction: { type: "credentials", fields: [] },
        }),
      advance: async () => attempt(2, {}),
      get: async () =>
        allowed ? attempt(3, { state: "complete", nextAction: { type: "none" } }) : attempt(2, {}),
    }),
  };
  const full = new Proxy(connected, {
    get: (target, key) =>
      typeof key === "string" && key in target ? target[key] : Reflect.get(client, key),
  });
  const view = await renderComponent(
    createElement(Screen, {
      client: full,
      approve: async (id: string) => void calls.push(`approve:${id}`),
      inChatConnect: {
        browser: {
          openAuthSession: async (url: string) => {
            calls.push(`open:${url}`);
            allowed = true;
          },
        },
        returnUrl: "https://console.example/return",
      },
    }),
  );
  await flush();
  const send = () =>
    [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((each) =>
      each.textContent?.includes("Send email"),
    );
  await actRun(() => send()!.click());
  for (let pass = 0; pass < 60 && calls.length < 2; pass += 1)
    await actRun(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));
  expect(calls).toEqual(["open:https://accounts.google.com/consent", "approve:approval-a"]);
  await view.unmount();
});

test("a refused decision says why and waits again; one that wasn't given changes nothing", async () => {
  const options: unknown[] = [];
  let answer: () => unknown = () => {
    throw new Error("Allow sharing with AI providers first");
  };
  const view = await renderComponent(
    createElement(Screen, {
      approve: async (...args: unknown[]) => {
        options.push(args[3]);
        return answer();
      },
    }),
  );
  await flush();
  const button = (label: string) =>
    [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
      (each) => each.getAttribute("aria-label") === label || each.textContent?.trim() === label,
    );
  await actRun(() => button("Approve")!.click());
  await flush();
  expect(view.container.textContent).toContain("Allow sharing with AI providers first");
  expect(options).toEqual([{ throwOnError: true }]);
  answer = () => null;
  await actRun(() => button("Try again")!.click());
  await flush();
  expect(view.container.textContent).not.toContain("Allow sharing with AI providers first");
  expect(button("Approve")!.disabled).toBe(false);
  answer = () => ({ id: "event" });
  await actRun(() => button("Approve")!.click());
  await flush();
  expect(button("Approve")).toBeUndefined();
  await view.unmount();
});
