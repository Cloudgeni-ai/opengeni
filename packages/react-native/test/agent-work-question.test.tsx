import { expect, mock, test } from "bun:test";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import {
  SESSION_EVENT_CONTENT_STEP_TYPES,
  type SessionEvent,
  type SessionEventListOptions,
} from "@opengeni/sdk";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "../../react/test/fake-client";
import { OpenGeniMessagesProvider } from "@opengeni/react/messages";
import { useSessionEvents } from "@opengeni/react/session";
import { labScenarios } from "@opengeni/react/testing";

/*
 * The native timeline draws a question the parent agent answered as one quiet
 * row inside the turn's work, and keeps a person's answer in the conversation.
 * An automation run is one plain line and its answer: never its instructions,
 * nothing for a run with nothing to say, and no work row for a reader who
 * never sees the agent's work. A message spoken in a voice call carries the
 * same voice marker as on web. A turn read back from history keeps its work
 * row before its steps are read. Host components are DOM stand-ins.
 */
type Recorded = { props: Record<string, unknown>; clears: number };
const inputs = new Map<string, Recorded>();
type Layout = { nativeEvent: { layout: { y: number; height: number } } };
type Scroll = {
  nativeEvent: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  };
};
type ScrollProps = {
  children?: ReactNode;
  onLayout(event: Layout): void;
  onContentSizeChange(width: number, height: number): void;
  onScrollBeginDrag(): void;
  onScroll(event: Scroll): void;
  onScrollEndDrag(event: Scroll): void;
  onMomentumScrollEnd(event: Scroll): void;
};
let scrollProps: ScrollProps;
let promptLayout: ((event: Layout) => void) | undefined;
const scrollOffsets: number[] = [];
/** The system text size a test reads with. */
let fontScale = 1;
let screenReaderOn = false;

function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
    onLayout?: (event: Layout) => void;
  }) {
    const child = props.children as {
      props?: { group?: { kind: string; item?: { kind: string } } };
    } | null;
    if (child?.props?.group?.kind === "item" && child.props.group.item?.kind === "user-message") {
      promptLayout = props.onLayout;
    }
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-testid": props.testID,
      },
      props.children,
    );
  };
}

mock.module("react-native", () => {
  const TextInput = forwardRef(function TextInput(props: Record<string, unknown>, ref) {
    const key = String(props.testID ?? props.accessibilityLabel);
    const entry = inputs.get(key) ?? { props, clears: 0 };
    entry.props = props;
    inputs.set(key, entry);
    useImperativeHandle(ref, () => ({
      clear: () => {
        entry.clears += 1;
      },
      focus: () => undefined,
    }));
    return createElement("input", {
      "data-key": key,
      "aria-label": props.accessibilityLabel,
    });
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    onLongPress?: () => void;
    accessible?: boolean;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        // A long press: React Native presses on release unless onLongPress is set.
        onContextMenu: () => (props.onLongPress ? props.onLongPress() : props.onPress?.()),
        "data-accessible": props.accessible === false ? "false" : undefined,
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "true" : undefined,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView: forwardRef(function ScrollView(props: ScrollProps, ref) {
      scrollProps = props;
      useImperativeHandle(ref, () => ({
        scrollTo: ({ y }: { y: number }) => scrollOffsets.push(y),
        scrollToEnd: () => scrollOffsets.push(Number.POSITIVE_INFINITY),
      }));
      return createElement("div", {}, props.children);
    }),
    ActivityIndicator: () => null,
    Pressable,
    TextInput,
    Platform: {
      OS: "ios",
      select: (options: Record<string, unknown>) => options.ios,
    },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    // Bun keeps one "react-native" module per test process: expose every
    // export a later test file's component graph links against.
    Modal: host("div"),
    KeyboardAvoidingView: host("div"),
    Keyboard: {
      isVisible: () => false,
      addListener: () => ({ remove: () => {} }),
      dismiss: () => {},
    },
    Animated: {
      View: host("div"),
      Text: host("span"),
      Value: class AnimatedValue {
        interpolate() {
          return "transparent";
        }
        setValue() {}
        stopAnimation() {}
      },
      add: () => 0,
      loop: () => ({ start: () => {}, stop: () => {} }),
      sequence: () => ({ start: () => {}, stop: () => {} }),
      spring: () => ({ start: () => {}, stop: () => {} }),
      timing: () => ({ start: () => {}, stop: () => {} }),
    },
    Easing: {
      out: () => (value: number) => value,
      cubic: (value: number) => value,
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    Alert: { alert: () => {} },
    AppState: {
      addEventListener: () => ({ remove: () => {} }),
      currentState: "active",
    },
    FlatList: host("div"),
    Image: host("img"),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      isScreenReaderEnabled: async () => screenReaderOn,
      addEventListener: () => ({ remove: () => {} }),
    },
    useWindowDimensions: () => ({ width: 390, height: 844, fontScale }),
  };
});
// Connection marks draw SVG logos through react-native-svg's CSS-aware renderer.
mock.module("react-native-svg/css", () => ({ SvgCss: () => null, SvgCssUri: () => null }));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    // Only the drawing surface is a DOM stand-in, so a test can find the orb.
    default: (props: { testID?: string; width?: number }) =>
      createElement("svg", { "data-testid": props.testID, width: props.width }),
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
const layoutAnimation = {
  duration: () => layoutAnimation,
  delay: () => layoutAnimation,
};
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: {
    linear: (value: number) => value,
    inOut: () => (value: number) => value,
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
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
mock.module("react-native-webview", () => ({ WebView: host("div") }));
mock.module("expo-glass-effect", () => ({
  GlassView: host("div"),
  isLiquidGlassAvailable: () => false,
}));
mock.module("expo-file-system", () => ({ Directory: Object, File: Object, Paths: {} }));

registerDom();

const { MessageTimeline } = await import("../src/timeline/message-timeline");
const { NativeTimelineMessagesProvider } = await import("../src/timeline/messages");

let sequence = 0;
function event(type: string, payload: unknown, turnId: string | null = "turn-1"): SessionEvent {
  sequence += 1;
  return {
    id: `evt-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(1718000000000 + sequence * 1000).toISOString(),
    turnId,
  } as SessionEvent;
}

function subSession(respondedByKind: string, outcome = "answered"): SessionEvent[] {
  sequence = 0;
  const questions = [
    {
      id: "base",
      kind: "single_select",
      label: "Target branch",
      prompt: "Where should the fix land?",
      options: [{ id: "both", label: "main and release/2026.10" }],
    },
  ];
  return [
    event("user.message", { text: "Land the fix." }, null),
    event("turn.started", {}),
    event("agent.message.completed", {
      messageId: "m1",
      text: "Which branches?",
    }),
    event("agent.toolCall.created", {
      id: "ask-1",
      name: "request_human_input",
      arguments: { questions },
    }),
    event("session.humanInput.requested", {
      request: { id: "review-base", toolCallId: "ask-1", questions },
    }),
    event("user.humanInputResponse", {
      requestId: "review-base",
      respondedByKind,
      response:
        outcome === "answered"
          ? { outcome, answers: [{ questionId: "base", values: ["both"] }] }
          : { outcome },
    }),
    event("agent.toolCall.output", { id: "ask-1", output: "{}" }),
    event("agent.message.completed", {
      messageId: "m2",
      text: "Landing it on both.",
    }),
    event("turn.completed", {}),
  ];
}

async function pressLabelled(container: HTMLElement, label: RegExp) {
  const button = [...container.querySelectorAll("button")].find((candidate) =>
    label.test(candidate.getAttribute("aria-label") ?? candidate.textContent ?? ""),
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
}

test("a question the parent agent answered is a quiet row inside the turn's work", async () => {
  const view = await renderComponent(<MessageTimeline events={subSession("agent_attempt")} />);
  try {
    const collapsed = view.container.textContent ?? "";
    expect(collapsed).toContain("Landing it on both.");
    expect(collapsed).not.toContain("Agent asked");
    expect(collapsed).not.toContain("Agent answered");
    expect(collapsed).not.toContain("Answered");

    await pressLabelled(view.container, /Worked for/);
    const work = view.container.textContent ?? "";
    expect(work).toContain("Asked");
    expect(work).toContain("Target branch → main and release/2026.10");
    expect(work).not.toContain("Agent answered");

    await pressLabelled(view.container, /^Asked: /);
    const details = view.container.textContent ?? "";
    expect(details).toContain("Where should the fix land?");
    expect(details).toContain("Agent answered");
    expect(details).not.toContain("Answered");
  } finally {
    await view.unmount();
  }
});

test("a question a person answered keeps its conversation card", async () => {
  const view = await renderComponent(<MessageTimeline events={subSession("human")} />);
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Agent asked");
    expect(text).toContain("Answered");
    expect(text).not.toContain("You answered");
    expect(text).toContain("main and release/2026.10");
  } finally {
    await view.unmount();
  }
});

test("an agent's skip is quiet work that honours the host's outcome copy", async () => {
  const view = await renderComponent(
    <NativeTimelineMessagesProvider
      messages={{
        humanInputOutcome: {
          answered: "You answered",
          skipped: "Skipped",
          expired: "Expired",
          cancelled: "Cancelled",
          agentSkipped: "Parent skipped",
        },
      }}
    >
      <MessageTimeline events={subSession("agent_attempt", "skipped")} />
    </NativeTimelineMessagesProvider>,
  );
  try {
    expect(view.container.textContent).not.toContain("Agent asked");
    await pressLabelled(view.container, /Worked for/);
    expect(view.container.textContent).toContain("Target branch → Skipped");
    // The spoken label has no arrow for screen readers to announce.
    await pressLabelled(view.container, /^Asked: Target branch: Skipped$/);
    expect(view.container.textContent).toContain("Parent skipped");
  } finally {
    await view.unmount();
  }
});

test("a system skip (a scheduled run's unanswered question) keeps its card", async () => {
  const view = await renderComponent(<MessageTimeline events={subSession("system", "skipped")} />);
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Agent asked");
    expect(text).toContain("Skipped");
  } finally {
    await view.unmount();
  }
});

test("startup disappears on first useful output, not just on turn completion", async () => {
  sequence = 0;
  // A start that just happened; one 30 seconds old says it is taking longer.
  const now = (each: SessionEvent): SessionEvent => ({
    ...each,
    occurredAt: new Date().toISOString(),
  });
  const events = [
    event("user.message", { text: "Plan a garden afternoon." }),
    event("turn.started", {}),
    event("turn.startup.phase.started", { phase: "model_preparation" }),
  ].map(now);
  const view = await renderComponent(<MessageTimeline events={events} />);
  try {
    expect(view.container.textContent).toContain("Working");
    // The animated orb is the default visual while the reply is prepared.
    expect(view.container.querySelector('[data-testid="thinking-orb"]')).not.toBeNull();
    await view.rerender(
      <MessageTimeline
        events={[
          ...events,
          now(event("agent.message.delta", { text: "Start with a short walk." })),
        ]}
      />,
    );
    expect(view.container.textContent).toContain("Start with a short walk.");
    expect(view.container.textContent).not.toContain("Working");
    expect(view.container.textContent).not.toContain("Waiting for a response");
    expect(view.container.querySelector('[data-testid="thinking-orb"]')).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("a start that runs past 30 seconds says it is taking longer than usual", async () => {
  sequence = 0;
  const events = [
    event("user.message", { text: "Plan a garden afternoon." }),
    event("turn.started", {}),
    event("turn.startup.phase.started", { phase: "model_preparation" }),
  ];
  const view = await renderComponent(<MessageTimeline events={events} />);
  try {
    expect(view.container.textContent).toContain("A little longer than usual");
  } finally {
    await view.unmount();
  }
});

test("useful output does not hide a failed preparation row", async () => {
  sequence = 0;
  const events = [
    event("user.message", { text: "Plan a garden afternoon." }),
    event("turn.started", {}),
    event("turn.startup.phase.failed", { phase: "tools", durationMs: 100 }),
  ];
  const view = await renderComponent(<MessageTimeline events={events} />);
  try {
    const failure = view.container.textContent ?? "";
    expect(failure).toMatch(/failed/i);
    await view.rerender(
      <MessageTimeline
        events={[...events, event("agent.message.delta", { text: "Here is what I can do." })]}
      />,
    );
    expect(view.container.textContent).toMatch(/failed/i);
  } finally {
    await view.unmount();
  }
});

/**
 * A turn as a session stores it: startup phases, a progress note, a hosted web
 * search (written again after the answer, as the SDK does), the answer, and
 * model bookkeeping between them.
 */
function searchedTurn(): SessionEvent[] {
  sequence = 0;
  const search = (status: string) => ({
    id: "ws_1",
    name: "web_search_call",
    arguments: null,
    raw: {
      id: "ws_1",
      name: "web_search_call",
      type: "hosted_tool_call",
      status,
      providerData: { id: "ws_1", type: "web_search_call", action: { type: "search", query: "q" } },
    },
  });
  return [
    event("user.message", { text: "Find the opening hours." }, null),
    event("turn.queued", { source: "user" }),
    event("turn.started", {}),
    event("turn.startup.phase.completed", { phase: "credential_mint", durationMs: 1 }),
    event("turn.startup.phase.started", { phase: "tools" }),
    event("turn.startup.phase.completed", { phase: "tools", durationMs: 100 }),
    event("agent.model.request", { phase: "started", requestId: "r1" }),
    event("agent.model.request", { phase: "first_byte", requestId: "r1" }),
    event("agent.reasoning.delta", { text: "Checking the site." }),
    event("agent.message.completed", { messageId: "m0", phase: "commentary", text: "Looking." }),
    event("agent.model.usage", { inputTokens: 1 }),
    event("agent.toolCall.created", search("in_progress")),
    event("agent.toolCall.created", search("completed")),
    event("agent.message.completed", {
      messageId: "m1",
      phase: "final_answer",
      text: "Open nine to five.",
    }),
    event("agent.model.usage", { inputTokens: 1 }),
    event("agent.toolCall.created", search("completed")),
    event("turn.completed", {}),
  ];
}

/**
 * A server's conversation read: steps stay out (they load per turn when the
 * reader opens it), and a turn's model requests up to its first response stay in.
 */
function conversationRead(store: readonly SessionEvent[], options: SessionEventListOptions = {}) {
  const content = new Set<string>(SESSION_EVENT_CONTENT_STEP_TYPES);
  let responded = false;
  const kept = new Set<string>();
  for (const each of store) {
    if (each.type !== "agent.model.request" || responded) continue;
    kept.add(each.id);
    responded = (each.payload as { phase?: string }).phase === "first_byte";
  }
  const include = options.includeTypes ? new Set<string>(options.includeTypes) : null;
  const exclude = new Set<string>(options.excludeTypes ?? []);
  const filtered =
    options.presentedToolCalls === "include" && exclude.has("agent.toolCall.created");
  const events = store.filter(
    (each) =>
      each.sequence > (options.after ?? 0) &&
      each.sequence < (options.before ?? Number.MAX_SAFE_INTEGER) &&
      (!include || include.has(each.type)) &&
      (!exclude.has(each.type) || (filtered && !content.has(each.type) && kept.has(each.id))),
  );
  return { events, hasMore: false, conversationFilter: filtered ? 2 : null };
}

test("a turn read back from history keeps its work row before its steps are read", async () => {
  const store = searchedTurn();
  const facets = {
    replace: [
      {
        id: "searched",
        summarize: ({ toolCalls }: { toolCalls: readonly unknown[] }) =>
          toolCalls.length > 0 ? { content: "Searched the web" } : null,
      },
    ],
  };
  const live = await renderComponent(<MessageTimeline events={store} facets={facets} />);
  try {
    expect(live.container.textContent).toContain("Worked for 15s · Searched the web");
  } finally {
    await live.unmount();
  }

  const client = fakeClient({
    getSession: async () => ({ lastSequence: store.at(-1)!.sequence, activeTurnId: null }) as never,
    listEvents: async (_workspaceId, _sessionId, options) =>
      conversationRead(store, options).events,
    // Paged reads, as current clients make them (an optional client method).
    ...{
      listEventPage: async (
        _workspaceId: string,
        _sessionId: string,
        options: SessionEventListOptions = {},
      ) => conversationRead(store, options),
    },
    streamEvents: (_workspaceId, _sessionId, options = {}) =>
      (async function* () {
        options.onOpen?.();
        // History only: nothing arrives live.
        yield* [];
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
      })(),
  });
  function Reloaded() {
    const feed = useSessionEvents(SESSION_ID, { client, workspaceId: WORKSPACE_ID });
    return (
      <MessageTimeline
        items={feed.timeline}
        events={feed.events}
        facets={facets}
        agentSignals={{ goal: false, commands: false }}
      />
    );
  }
  const reloaded = await renderComponent(<Reloaded />);
  try {
    await flush(20);
    await flush(20);
    const collapsed = reloaded.container.textContent ?? "";
    expect(collapsed).toContain("Open nine to five.");
    // The steps are not read yet, so only what the window knows: the span.
    expect(collapsed).toContain("Worked for 15s");
    expect(collapsed).not.toContain("Searched the web");

    // Opening the row reads its steps, and the summary is whole again.
    await pressLabelled(reloaded.container, /Worked for/);
    await flush(20);
    await flush(20);
    expect(reloaded.container.textContent).toContain("Worked for 15s · Searched the web");
    expect(reloaded.container.querySelector('[aria-label="Searched the web"]')).not.toBeNull();
  } finally {
    await reloaded.unmount();
  }
});

test("an open work group draws its web search row when the host's renderer declines it", async () => {
  // A host renderer draws its own tools and returns null for the rest, which
  // keep the shared row (plain details here, as a host may ask for).
  const view = await renderComponent(
    <MessageTimeline events={searchedTurn()} renderTool={() => null} toolDetails="plain" />,
  );
  try {
    await pressLabelled(view.container, /Worked for/);
    const row = view.container.querySelector('[aria-label="Searched the web"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("Searched the web");
    expect(view.container.textContent).toContain("Looking.");
  } finally {
    await view.unmount();
  }
});

test("a work group's chevrons and icons grow with the system text size", async () => {
  const widths = async (scale: number) => {
    fontScale = scale;
    const view = await renderComponent(<MessageTimeline events={searchedTurn()} />);
    try {
      const header = [...view.container.querySelectorAll("button")].find((button) =>
        /Worked for/.test(button.textContent ?? ""),
      )!;
      const headerChevron = Number(header.querySelector("svg")?.getAttribute("width"));
      await pressLabelled(view.container, /Worked for/);
      const search = view.container.querySelector('[aria-label="Searched the web"]')!;
      // The row's chevron, then its tool icon.
      const rowIcons = [...search.querySelectorAll("svg")].map((svg) =>
        Number(svg.getAttribute("width")),
      );
      return { headerChevron, rowIcons };
    } finally {
      await view.unmount();
      fontScale = 1;
    }
  };
  expect(await widths(1)).toEqual({ headerChevron: 14, rowIcons: [14, 14] });
  // The largest accessibility text size is about 3.1 times the default.
  expect(await widths(3.1)).toEqual({ headerChevron: 43, rowIcons: [43, 43] });
});

test("layout and programmatic momentum keep the answer start; a reader's scroll releases it", async () => {
  sequence = 0;
  scrollOffsets.length = 0;
  promptLayout = undefined;
  const events = [
    event("user.message", { text: "Plan a garden afternoon." }),
    event("turn.started", {}),
  ];
  const view = await renderComponent(<MessageTimeline events={events} />);
  const scrollEvent = (y: number): Scroll => ({
    nativeEvent: {
      contentOffset: { y },
      contentSize: { height: 2000 },
      layoutMeasurement: { height: 500 },
    },
  });
  try {
    await act(async () => {
      scrollProps.onLayout({ nativeEvent: { layout: { y: 0, height: 500 } } });
      scrollProps.onContentSizeChange(390, 2000);
    });
    expect(scrollOffsets).toHaveLength(0);
    await act(async () => {
      promptLayout!({ nativeEvent: { layout: { y: 36, height: 124 } } });
      scrollProps.onContentSizeChange(390, 2000);
    });
    expect(scrollOffsets.at(-1)).toBe(24);
    // UIKit can report momentum completion for our own scroll, without a drag.
    await act(async () => {
      scrollProps.onMomentumScrollEnd(scrollEvent(1500));
      scrollProps.onContentSizeChange(390, 2300);
    });
    expect(scrollOffsets.at(-1)).toBe(24);
    await act(async () => {
      scrollProps.onScrollBeginDrag();
      scrollProps.onScroll(scrollEvent(400));
      scrollProps.onScrollEndDrag(scrollEvent(400));
      scrollProps.onMomentumScrollEnd(scrollEvent(600));
    });
    const count = scrollOffsets.length;
    await act(async () => scrollProps.onContentSizeChange(390, 2500));
    expect(scrollOffsets).toHaveLength(count);
    // Sending resumes answer-start following rather than tail following.
    await view.rerender(<MessageTimeline events={events} followLatestSignal={1} />);
    expect(scrollOffsets).toHaveLength(count + 1);
    expect(scrollOffsets.at(-1)).toBe(24);
  } finally {
    await view.unmount();
  }
});

test("opting out of own-send follow keeps the native reading position and manual jump", async () => {
  sequence = 0;
  scrollOffsets.length = 0;
  const events = [event("user.message", { text: "Plan a garden afternoon." })];
  const view = await renderComponent(<MessageTimeline events={events} followOwnSend={false} />);
  try {
    const readerScroll: Scroll = {
      nativeEvent: {
        contentOffset: { y: 400 },
        contentSize: { height: 2000 },
        layoutMeasurement: { height: 500 },
      },
    };
    await act(async () => {
      scrollProps.onLayout({ nativeEvent: { layout: { y: 0, height: 500 } } });
      promptLayout!({ nativeEvent: { layout: { y: 36, height: 124 } } });
      scrollProps.onContentSizeChange(390, 2000);
      scrollProps.onScrollBeginDrag();
      scrollProps.onScroll(readerScroll);
      scrollProps.onScrollEndDrag(readerScroll);
    });
    const count = scrollOffsets.length;
    await view.rerender(
      <MessageTimeline events={events} followLatestSignal={1} followOwnSend={false} />,
    );
    await act(async () => scrollProps.onContentSizeChange(390, 2100));
    expect(scrollOffsets).toHaveLength(count);

    // Re-enabling the option does not replay the send that already happened.
    await view.rerender(<MessageTimeline events={events} followLatestSignal={1} />);
    expect(scrollOffsets).toHaveLength(count);

    const jump = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Jump to latest"]',
    );
    expect(jump).not.toBeNull();
    await act(async () => jump!.click());
    expect(scrollOffsets.at(-1)).toBe(1600);

    await view.rerender(
      <MessageTimeline events={events} followLatestSignal={2} followOwnSend={false} />,
    );
    expect(scrollOffsets.at(-1)).toBe(1600);
    await act(async () => scrollProps.onContentSizeChange(390, 2200));
    expect(scrollOffsets.at(-1)).toBe(1700);
  } finally {
    await view.unmount();
  }
});

const INSTRUCTIONS = "Continue this conversation when a ticket is assigned to the signed-in user.";

test("a settled last row the reader touched keeps its place as it changes height", async () => {
  sequence = 0;
  scrollOffsets.length = 0;
  promptLayout = undefined;
  const settled = [
    event("user.message", { text: "Show my open orders." }),
    event("turn.started", {}),
    event("agent.message.completed", { messageId: "m1", phase: "final", text: "Here they are." }),
    event("turn.completed", {}),
  ];
  const view = await renderComponent(<MessageTimeline events={settled} />);
  const touchable = scrollProps as ScrollProps & { onTouchStart(): void };
  try {
    // The answer ends above the composer: the reader is at the end, below the
    // prompt's reading position.
    await act(async () => {
      scrollProps.onLayout({ nativeEvent: { layout: { y: 0, height: 500 } } });
      promptLayout!({ nativeEvent: { layout: { y: 400, height: 50 } } });
      scrollProps.onContentSizeChange(390, 700);
    });
    expect(scrollOffsets.at(-1)).toBe(200);
    // Late layout nobody touched (an image decoding) still follows the end.
    await act(async () => scrollProps.onContentSizeChange(390, 720));
    expect(scrollOffsets.at(-1)).toBe(220);

    // The reader taps a row inside a host-rendered card at the end: it shows a
    // slightly taller placeholder, then its rows. Nothing scrolls.
    const count = scrollOffsets.length;
    await act(async () => {
      touchable.onTouchStart();
      scrollProps.onContentSizeChange(390, 725);
    });
    await act(async () => scrollProps.onContentSizeChange(390, 799));
    expect(scrollOffsets).toHaveLength(count);

    // A session event that shows nothing new (status telemetry while the
    // host card loads more rows) is not something arriving: the card's
    // growth still keeps the reader's place.
    const withStatus = [...settled, event("session.status.changed", { status: "idle" }, null)];
    await view.rerender(<MessageTimeline events={withStatus} />);
    await act(async () => scrollProps.onContentSizeChange(390, 979));
    expect(scrollOffsets).toHaveLength(count);

    // Something new arriving is followed again.
    await view.rerender(
      <MessageTimeline
        events={[
          ...withStatus,
          event("agent.message.completed", { messageId: "m2", phase: "final", text: "One more." }),
        ]}
      />,
    );
    await act(async () => scrollProps.onContentSizeChange(390, 1040));
    // Back to the prompt's reading position, now that the end is below it.
    expect(scrollOffsets.at(-1)).toBe(388);
  } finally {
    await view.unmount();
  }
});

// An empty chat at the largest text size (1 Dec 2026): a host's tall empty
// state opened scrolled to its end, with Jump to latest showing.
test("an empty timeline opens at its top, with no jump to latest", async () => {
  scrollOffsets.length = 0;
  fontScale = 3.12;
  const view = await renderComponent(
    <MessageTimeline events={[]} emptyState={<div aria-label="empty-state" />} />,
  );
  const atTop: Scroll = {
    nativeEvent: {
      contentOffset: { y: 0 },
      contentSize: { height: 1600 },
      layoutMeasurement: { height: 420 },
    },
  };
  try {
    await act(async () => {
      scrollProps.onLayout({ nativeEvent: { layout: { y: 0, height: 420 } } });
      scrollProps.onContentSizeChange(375, 1600);
      scrollProps.onScroll(atTop);
    });
    expect(view.container.querySelector('[aria-label="empty-state"]')).not.toBeNull();
    expect(scrollOffsets.length).toBeGreaterThan(0);
    expect(scrollOffsets.every((offset) => offset === 0)).toBe(true);
    expect(view.container.querySelector('[aria-label="Jump to latest"]')).toBeNull();
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

function automationRun(member: Record<string, unknown>, answer: string): SessionEvent[] {
  sequence = 0;
  return [
    event(
      "system.update.delivered",
      {
        members: [
          {
            id: "update-1",
            kind: "scheduled_occurrence",
            sourceId: "run-1",
            classification: "info",
            ...member,
          },
        ],
      },
      "run",
    ),
    event("turn.started", {}, "run"),
    event("agent.toolCall.created", { id: "call-1", name: "get_ticket", arguments: {} }, "run"),
    event("agent.toolCall.output", { id: "call-1", output: "{}" }, "run"),
    event("agent.message.completed", { messageId: "m1", phase: "final", text: answer }, "run"),
    event("turn.completed", {}, "run"),
  ];
}

const named = {
  summary: "Ticket assigned to you",
  automation: {
    name: "Ticket assigned to you",
    eventSummaries: ["T-4907 Refund request"],
    eventCount: 1,
  },
};

const workRow = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].find((button) =>
    /Worked for|Steps/.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
  );

test("an automation run reads as one line saying what happened, then the answer", async () => {
  const view = await renderComponent(
    <MessageTimeline events={automationRun(named, "Contoso wants a refund.")} />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Ticket assigned to you: T-4907 Refund request");
    expect(text).toContain("Contoso wants a refund.");
    expect(text).not.toContain("Continue this conversation");
  } finally {
    await view.unmount();
  }
});

test("an older run never shows its instructions", async () => {
  const view = await renderComponent(
    <MessageTimeline events={automationRun({ summary: INSTRUCTIONS }, "Done.")} />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Automation run");
    expect(text).not.toContain("Continue this conversation");
  } finally {
    await view.unmount();
  }
});

test("a run with nothing for the person is not drawn", async () => {
  const view = await renderComponent(<MessageTimeline events={automationRun(named, "NO_REPLY")} />);
  try {
    const text = view.container.textContent ?? "";
    expect(text).not.toContain("Ticket assigned to you");
    expect(text).not.toContain("NO_REPLY");
  } finally {
    await view.unmount();
  }
});

test("without agent signals there is no work row under the line", async () => {
  const events = automationRun(named, "Contoso wants a refund.");
  const full = await renderComponent(<MessageTimeline events={events} />);
  try {
    expect(workRow(full.container)).toBeDefined();
  } finally {
    await full.unmount();
  }
  const simple = await renderComponent(<MessageTimeline events={events} agentSignals={false} />);
  try {
    expect(workRow(simple.container)).toBeUndefined();
    const text = simple.container.textContent ?? "";
    expect(text).toContain("Ticket assigned to you: T-4907 Refund request");
    expect(text).toContain("Contoso wants a refund.");
  } finally {
    await simple.unmount();
  }
});

test("only agentSignals' turnDetail switch replaces the host's facets with the status", async () => {
  sequence = 0;
  const events = [
    event("user.message", { text: "Update the records." }, null),
    event("turn.started", {}),
    event("agent.toolCall.created", { id: "call-1", name: "update_records", arguments: {} }),
    event("agent.toolCall.output", { id: "call-1", output: "{}" }),
    event("agent.message.completed", { messageId: "m1", phase: "final", text: "Done." }),
    event("turn.completed", {}),
  ];
  const facets = {
    replace: [{ id: "records", summarize: () => ({ content: "2 records updated" }) }],
  };
  const rowText = async (agentSignals: Parameters<typeof MessageTimeline>[0]["agentSignals"]) => {
    const view = await renderComponent(
      <MessageTimeline events={events} facets={facets} agentSignals={agentSignals} />,
    );
    try {
      return view.container.textContent ?? "";
    } finally {
      await view.unmount();
    }
  };
  expect(await rowText(undefined)).toContain("2 records updated");
  expect(await rowText({ goal: false, agents: false, commands: false })).toContain(
    "2 records updated",
  );
  expect(await rowText({ turnDetail: false })).not.toContain("2 records updated");
  expect(await rowText(false)).not.toContain("2 records updated");
});

test("an ID in what the event says goes with its label, never leaving it dangling", async () => {
  const withId = {
    summary: "Ticket assigned to you",
    automation: {
      name: "Ticket assigned to you",
      eventSummaries: [
        "T-4907 Refund request. Organisation: 3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c.",
      ],
      eventCount: 1,
    },
  };
  const view = await renderComponent(
    <MessageTimeline events={automationRun(withId, "Contoso wants a refund.")} />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("Ticket assigned to you: T-4907 Refund request.");
    expect(text).not.toContain("Organisation");
    expect(text).not.toContain("3f2b8c1e");
  } finally {
    await view.unmount();
  }
});

function voiceEvents(): SessionEvent[] {
  return labScenarios().find((scenario) => scenario.id === "voice")!.events;
}

test("a message spoken in a voice call carries the voice marker, and a typed one does not", async () => {
  const typed = subSession("human");
  const view = await renderComponent(<MessageTimeline events={[...voiceEvents()]} />);
  const plain = await renderComponent(<MessageTimeline events={typed} />);
  try {
    const markers = [...view.container.querySelectorAll("[data-testid='user-message-voice']")];
    expect(markers.map((marker) => marker.textContent)).toEqual(["Voice request", "Voice handoff"]);
    expect(plain.container.querySelector("[data-testid='user-message-voice']")).toBeNull();
    expect(plain.container.querySelector("[data-testid='user-message-voice-context']")).toBeNull();

    // The context the call sent stays closed until asked for.
    const contexts = view.container.querySelectorAll("[data-testid='user-message-voice-context']");
    expect(contexts).toHaveLength(2);
    expect(view.container.textContent).not.toContain("did the export run last night?");
    const toggle = contexts[0]!.querySelector("button")!;
    expect(toggle.textContent).toBe("Context sent to agent");
    await act(async () => toggle.click());
    expect(contexts[0]!.textContent).toContain("did the export run last night?");
    // Each message's context opens on its own.
    expect(contexts[1]!.textContent).not.toContain("send the row count");
  } finally {
    await view.unmount();
    await plain.unmount();
  }
});

test("the voice marker reads in the host's language", async () => {
  const view = await renderComponent(
    <OpenGeniMessagesProvider
      locale="nb"
      messages={{
        "messageTimeline.voiceRequest": "Taleforespørsel",
        "messageTimeline.voiceHandoff": "Taleoverlevering",
        "messageTimeline.voiceContextSent": "Kontekst sendt til agenten",
      }}
    >
      <MessageTimeline events={[...voiceEvents()]} />
    </OpenGeniMessagesProvider>,
  );
  try {
    const markers = [...view.container.querySelectorAll("[data-testid='user-message-voice']")];
    expect(markers.map((marker) => marker.textContent)).toEqual([
      "Taleforespørsel",
      "Taleoverlevering",
    ]);
    expect(view.container.textContent).toContain("Kontekst sendt til agenten");
  } finally {
    await view.unmount();
  }
});

function failedCommandTurn(): SessionEvent[] {
  sequence = 0;
  return [
    event("user.message", { text: "Find the estimate." }, null),
    event("turn.started", {}),
    event("agent.toolCall.created", {
      id: "c1",
      name: "exec_command",
      arguments: { cmd: "rg -n estimate .opengeni/skills" },
    }),
    event("agent.toolCall.output", {
      id: "c1",
      output:
        "Process exited with code 2\nOutput:\nrg: .opengeni/skills: No such file or directory",
    }),
    event("agent.message.completed", { messageId: "m1", phase: "final_answer", text: "Found it." }),
    event("turn.completed", {}),
  ];
}

test("a host's plain tool details reach the timeline's rows", async () => {
  // The host asks for plain details; a failed command then reads as failed,
  // without its command, its output or its exit code.
  const plain = await renderComponent(
    <MessageTimeline events={failedCommandTurn()} toolDetails="plain" />,
  );
  const full = await renderComponent(<MessageTimeline events={failedCommandTurn()} />);
  try {
    await pressLabelled(plain.container, /Worked for|Running a command|Ran a command/);
    const text = plain.container.textContent ?? "";
    expect(text).toContain("Running a command");
    expect(text).toContain("failed");
    expect(text).not.toContain(".opengeni");
    expect(text).not.toContain("exit 2");
    await pressLabelled(full.container, /Worked for|Running|Searching|Ran/);
    expect(full.container.textContent).toContain("exit 2");
  } finally {
    await plain.unmount();
    await full.unmount();
  }
});

test("a message sent with only attachments shows them, not the stand-in text", async () => {
  sequence = 0;
  const events = [
    event(
      "user.message",
      {
        text: "(see attached context)",
        resources: [{ kind: "file", fileId: "f1", name: "capture.m4a", mimeType: "audio/mp4" }],
      },
      null,
    ),
    event("user.message", { text: "(see attached context)" }, null),
  ];
  const view = await renderComponent(
    <MessageTimeline
      events={events}
      renderUserAttachments={() => <p>attachment</p>}
      renderMessageActions={() => <p>actions</p>}
    />,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("attachment");
    // The message without attachments keeps its words.
    expect(text.split("(see attached context)").length - 1).toBe(1);
    // With no body to tap, the attachments-only message keeps its row.
    expect(text.split("actions").length - 1).toBe(1);
  } finally {
    await view.unmount();
  }
});

test("on a phone only the latest reply shows copy and time; a tap shows another's, a second tap hides it", async () => {
  sequence = 0;
  const exchange = (turn: string, question: string, answer: string) => [
    event("user.message", { text: question }, null),
    event("turn.started", {}, turn),
    event("agent.message.completed", { text: answer, messageId: `${turn}-answer` }, turn),
    event("turn.completed", { output: answer }, turn),
  ];
  const events = [
    ...exchange("turn-1", "First question", "First answer"),
    ...exchange("turn-2", "Second question", "Latest answer"),
  ];
  const view = await renderComponent(<MessageTimeline events={events} onCopy={() => {}} />);
  try {
    await flush(20);
    const copies = () => view.container.querySelectorAll('[aria-label="Copy message"]').length;
    // The latest reply's row only.
    expect(copies()).toBe(1);
    const tapTarget = (text: string) =>
      [...view.container.querySelectorAll("button")].find((button) => button.textContent === text)!;
    // The latest reply's row stays put.
    await act(async () => tapTarget("Latest answer").click());
    expect(copies()).toBe(1);
    // A message body is not one accessibility element, so links inside stay reachable.
    expect(tapTarget("First answer").getAttribute("data-accessible")).toBe("false");
    // Selecting text (a long press) doesn't toggle the row.
    await act(async () => {
      tapTarget("First answer").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    expect(copies()).toBe(1);
    await act(async () => tapTarget("First answer").click());
    expect(copies()).toBe(2);
    await act(async () => tapTarget("First question").click());
    expect(copies()).toBe(3);
    await act(async () => tapTarget("First answer").click());
    await act(async () => tapTarget("First question").click());
    expect(copies()).toBe(1);
  } finally {
    await view.unmount();
  }
});

test("on a phone a progress note mid-turn doesn't take the latest reply's copy and time", async () => {
  sequence = 0;
  const events = [
    event("user.message", { text: "First question" }, null),
    event("turn.started", {}, "turn-1"),
    event(
      "agent.message.completed",
      { text: "Earlier answer", messageId: "turn-1-answer" },
      "turn-1",
    ),
    event("turn.completed", { output: "Earlier answer" }, "turn-1"),
    event("user.message", { text: "Next question" }, null),
    event("turn.started", {}, "turn-2"),
    event(
      "agent.message.completed",
      { text: "Checking the logs", messageId: "turn-2-note", phase: "commentary" },
      "turn-2",
    ),
  ];
  const view = await renderComponent(<MessageTimeline events={events} onCopy={() => {}} />);
  try {
    await flush(20);
    const rows = [...view.container.querySelectorAll('[aria-label="Copy message"]')];
    // The earlier answer keeps its row while the turn's notes come in.
    expect(rows).toHaveLength(1);
    const answer = [...view.container.querySelectorAll("button")].find(
      (button) => button.textContent === "Earlier answer",
    )!;
    expect(answer.parentElement?.parentElement?.contains(rows[0]!) ?? false).toBe(true);
  } finally {
    await view.unmount();
  }
});

test("on a phone the last reply keeps copy and time while the next one streams", async () => {
  sequence = 0;
  const events = [
    event("user.message", { text: "First question" }, null),
    event("turn.started", {}, "turn-1"),
    event(
      "agent.message.completed",
      { text: "Earlier answer", messageId: "turn-1-answer" },
      "turn-1",
    ),
    event("turn.completed", { output: "Earlier answer" }, "turn-1"),
    event("user.message", { text: "Next question" }, null),
    event("turn.started", {}, "turn-2"),
    event(
      "agent.message.delta",
      { text: "Here is the start", messageId: "turn-2-answer", phase: "final_answer" },
      "turn-2",
    ),
  ];
  const view = await renderComponent(<MessageTimeline events={events} onCopy={() => {}} />);
  try {
    await flush(20);
    // The streaming reply draws no row yet; the finished one keeps its row.
    expect(view.container.querySelectorAll('[aria-label="Copy message"]')).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

test("with VoiceOver on every message shows copy and time, and taps don't hide them", async () => {
  sequence = 0;
  screenReaderOn = true;
  const exchange = (turn: string, question: string, answer: string) => [
    event("user.message", { text: question }, null),
    event("turn.started", {}, turn),
    event("agent.message.completed", { text: answer, messageId: `${turn}-answer` }, turn),
    event("turn.completed", { output: answer }, turn),
  ];
  const events = [
    ...exchange("turn-1", "First question", "First answer"),
    ...exchange("turn-2", "Second question", "Latest answer"),
  ];
  const view = await renderComponent(<MessageTimeline events={events} onCopy={() => {}} />);
  try {
    await flush(20);
    const copies = () => view.container.querySelectorAll('[aria-label="Copy message"]').length;
    expect(copies()).toBe(4);
    const tapTarget = (text: string) =>
      [...view.container.querySelectorAll("button")].find((button) => button.textContent === text)!;
    await act(async () => tapTarget("First answer").click());
    expect(copies()).toBe(4);
  } finally {
    screenReaderOn = false;
    await view.unmount();
  }
});
