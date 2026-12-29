import { beforeEach, expect, mock, test } from "bun:test";
import { createElement, useCallback, useState, type ReactNode } from "react";
import { actRun, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements. The session screen and its stuck card are the
 * real ones; the timeline only draws its trailing slot.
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

const alerts: unknown[][] = [];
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
    Alert: { alert: (...args: unknown[]) => void alerts.push(args) },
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
 * The native stuck card's "Try again" must stay busy while its recheck is in
 * flight, so a second tap cannot send a second Resume.
 */
const timelinePath = new URL("../src/timeline/message-timeline.tsx", import.meta.url).pathname;
let timelineFailure: Error | null = null;
mock.module(timelinePath, () => ({
  MessageTimeline: (props: { trailing?: ReactNode }) => {
    if (timelineFailure) throw timelineFailure;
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
const { OpenGeniNativeSessionView } = await import("../src/session-view");
const { OpenGeniContext } = await import("../../react/src/session-context");
const { useSessionControl } = await import("../../react/src/hooks/use-session-control");
const { flush } = await import("../../react/test/render-hook");
const { AnswerNotUsedError } = await import("../../react/src/answer-not-used");

const grantBlockedSession = {
  id: "session-a",
  workspaceId: "workspace-a",
  status: "requires_action",
  activeSandboxId: null,
  effectiveControl: { state: "active", controlVersion: 4, controlEtag: "etag-4" },
  // A failure nothing signals a fix for: the only kind that offers Try again.
  admissionBlock: {
    reason: "database_claim_rejected",
    sqlState: "23505",
    retryPolicy: "explicit_recheck",
    blockedAt: "2026-10-21T12:40:43Z",
  },
};

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const resumes: { args: unknown[]; done: ReturnType<typeof deferred> }[] = [];
let session: Omit<typeof grantBlockedSession, "activeSandboxId" | "admissionBlock"> & {
  activeSandboxId: string | null;
  admissionBlock: Record<string, string>;
} = grantBlockedSession;
let machinesResponse: unknown = null;
let answerError: Error | null = null;
const client = new Proxy(
  {
    listMachines: async () => machinesResponse,
    resumeSession: (...args: unknown[]) => {
      const done = deferred();
      resumes.push({ args, done });
      return done.promise;
    },
  } as Record<string, unknown>,
  {
    get(target, key) {
      if (key === "then" || typeof key !== "string") return undefined;
      return target[key] ?? (async () => null);
    },
  },
);

beforeEach(() => {
  resumes.length = 0;
  timelineFailure = null;
  session = grantBlockedSession;
  machinesResponse = null;
  answerError = null;
  alerts.length = 0;
});

const noop = async () => {};
function Screen({ view = "screen" }: { view?: "screen" | "session-view" }) {
  const [shownAnswerError, setShownAnswerError] = useState(answerError);
  const clearMutationError = useCallback(() => setShownAnswerError(null), []);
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
    approvals: [],
    control,
    humanInput: {
      requests: [],
      respondingRequestId: null,
      respond: noop,
      mutationError: shownAnswerError,
      clearMutationError,
    },
    goal: { goal: null },
    lineage: { lineage: null },
    active: true,
    admissionBlocked: true,
    displayStatus: "blocked",
    runActive: false,
    error: null,
    refresh: noop,
  };
  if (view === "session-view") {
    return createElement(OpenGeniNativeSessionView, {
      controller: controller as never,
      renderComposer: () => null,
    } as never);
  }
  return createElement(NativeSessionScreen, {
    controller: controller as never,
    renderComposer: () => null,
  } as never);
}

// The phone app mounts the screen without an OpenGeniProvider; a host may add one.
async function renderScreen(options: { provider?: boolean } = {}) {
  const view = await renderComponent(
    options.provider
      ? createElement(
          OpenGeniContext.Provider,
          { value: { client, workspaceId: "workspace-a" } as never },
          createElement(Screen),
        )
      : createElement(Screen),
  );
  const retry = () => {
    const button = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Try again"]',
    );
    if (!button) throw new Error(`Try again is not shown: ${view.container.textContent}`);
    return button;
  };
  return { view, retry };
}

test("the stuck card's Try again stays busy while its recheck runs, so a second tap sends nothing", async () => {
  const { view, retry } = await renderScreen();
  expect(retry().disabled).toBe(false);
  await actRun(() => retry().click());
  await flush();
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!.args.slice(0, 2)).toEqual(["workspace-a", "session-a"]);
  expect(resumes[0]!.args[2]).toMatchObject({ expectedControlEtag: "etag-4" });
  // In flight: the button is disabled (busy) and a second tap is ignored.
  expect(retry().disabled).toBe(true);
  await actRun(() => retry().click());
  await flush();
  expect(resumes).toHaveLength(1);
  // The recheck settles: the button is usable again.
  await actRun(async () => {
    resumes[0]!.done.resolve({ session });
  });
  await flush();
  expect(retry().disabled).toBe(false);
  expect(view.container.textContent).not.toContain("That didn't go through");
  await view.unmount();
});

test("a refused recheck says so and lets the person try again", async () => {
  const { view, retry } = await renderScreen();
  await actRun(() => retry().click());
  await flush();
  expect(retry().disabled).toBe(true);
  await actRun(async () => {
    resumes[0]!.done.reject(new Error("control conflict"));
  });
  await flush();
  expect(view.container.textContent).toContain("That didn't go through");
  expect(retry().disabled).toBe(false);
  await actRun(() => retry().click());
  await flush();
  expect(resumes).toHaveLength(2);
  await actRun(async () => {
    resumes[1]!.done.resolve({ session });
  });
  await flush();
  await view.unmount();
});

test("a blocked chat opens without an OpenGeniProvider, as the phone app mounts it", async () => {
  const { view, retry } = await renderScreen();
  expect(retry().disabled).toBe(false);
  await view.unmount();
  const wrapped = await renderScreen({ provider: true });
  expect(wrapped.retry().disabled).toBe(false);
  await wrapped.view.unmount();
});

test("a chat that fails to draw offers Retry instead of taking the app down", async () => {
  const errors = console.error;
  console.error = () => {};
  try {
    timelineFailure = new Error("render exploded");
    const view = await renderComponent(createElement(Screen));
    expect(view.container.textContent).toContain("render exploded");
    expect(view.container.textContent).toContain("Couldn't load this session");
    timelineFailure = null;
    const button = Array.from(view.container.querySelectorAll("button")).find((element) =>
      element.textContent?.includes("Retry"),
    );
    expect(button).toBeDefined();
    await actRun(() => button!.click());
    await flush();
    expect(view.container.querySelector('[data-testid="timeline"]')).not.toBeNull();
    await view.unmount();
  } finally {
    console.error = errors;
  }
});

const ownerOnlySession = {
  ...grantBlockedSession,
  activeSandboxId: "owner-laptop",
  admissionBlock: {
    reason: "database_claim_rejected",
    sqlState: "42501",
    retryPolicy: "explicit_recheck",
    blockedAt: "2026-10-26T18:46:43Z",
  },
};

// Machine reads are cached per client, so this runs before machine access is known.
test("without machine access the same refusal reads as a permission check that starts by itself", async () => {
  session = ownerOnlySession;
  const view = await renderComponent(createElement(Screen));
  await flush();
  expect(view.container.textContent).toContain("Permission needed");
  expect(view.container.textContent).toContain("A permission check stopped your next message.");
  expect(view.container.textContent).toContain(
    "or a workspace admin, can fix this. The message starts by itself once they do.",
  );
  expect(view.container.querySelector("button")).toBeNull();
  await view.unmount();
});

test("the machine's owner gets Machine access needed and Allow for this chat, which never resends", async () => {
  session = {
    ...ownerOnlySession,
    id: "session-c",
    tenancy: { visibility: "private", authorityEpoch: 2 },
  } as never;
  const grants: unknown[][] = [];
  (client as Record<string, unknown>).listUserResourceAuthorities = async () => ({
    authorities: [
      {
        authorityId: "laptop-authority",
        resourceKind: "connected_machine",
        resourceId: "laptop-enrollment",
        status: "active",
      },
    ],
    nextCursor: null,
  });
  (client as Record<string, unknown>).issueUserResourceGrant = async (...args: unknown[]) => {
    grants.push(args);
    return {};
  };
  machinesResponse = {
    activeSandboxId: "owner-laptop",
    activeEpoch: 1,
    machines: [
      {
        sandboxId: "owner-laptop",
        enrollmentId: "laptop-enrollment",
        name: "Kari's laptop",
        scope: "user",
        state: "online",
        active: true,
      },
    ],
    sessionMachineAccess: {
      sandboxId: "owner-laptop",
      machineName: "Kari's laptop",
      ownerName: "Kari",
      isOwner: true,
      queuedTurnBlocked: false,
    },
  };
  try {
    const view = await renderComponent(createElement(Screen));
    await flush();
    expect(view.container.textContent).toContain("Machine access needed");
    expect(view.container.textContent).not.toContain("Permission needed");
    const allow = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Allow for this chat"]',
    );
    expect(allow).not.toBeNull();
    await actRun(async () => {
      allow!.click();
      allow!.click();
    });
    await flush();
    expect(grants).toHaveLength(1);
    expect(grants[0]![1]).toBe("laptop-authority");
    expect(grants[0]![2]).toMatchObject({ mode: "session", sessionId: "session-c" });
    expect(resumes).toHaveLength(0);
    await view.unmount();
  } finally {
    delete (client as Record<string, unknown>).listUserResourceAuthorities;
    delete (client as Record<string, unknown>).issueUserResourceGrant;
  }
});

for (const [kind, sharedLine] of [
  ["shared", true],
  // A Personal workspace has nobody else in it, whatever the chat's visibility.
  ["personal", false],
] as const) {
  test(`in a ${kind} workspace's shared chat the owner ${sharedLine ? "learns" : "is not told"} that Allow lets the workspace see what runs on the machine`, async () => {
    // Machine reads are cached per session, so this chat is a fresh one. A paused
    // chat shows the pause banner here instead of this card.
    session = {
      ...ownerOnlySession,
      id: `session-shared-${kind}`,
      tenancy: { visibility: "workspace", authorityEpoch: 2 },
    } as never;
    (client as Record<string, unknown>).getWorkspace = async () => ({ id: "workspace-1", kind });
    (client as Record<string, unknown>).listUserResourceAuthorities = async () => ({
      authorities: [
        {
          authorityId: "laptop-authority",
          resourceKind: "connected_machine",
          resourceId: "laptop-enrollment",
          status: "active",
        },
      ],
      nextCursor: null,
    });
    machinesResponse = {
      activeSandboxId: "owner-laptop",
      activeEpoch: 1,
      machines: [
        {
          sandboxId: "owner-laptop",
          enrollmentId: "laptop-enrollment",
          name: "Kari's laptop",
          scope: "user",
          state: "online",
          active: true,
        },
      ],
      sessionMachineAccess: {
        sandboxId: "owner-laptop",
        machineName: "Kari's laptop",
        ownerName: "Kari",
        isOwner: true,
        queuedTurnBlocked: false,
      },
    };
    try {
      const view = await renderComponent(createElement(Screen));
      await flush();
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain("Machine access needed");
      const line = "People in this workspace will see what the agent does on the machine.";
      if (sharedLine) expect(text).toContain(line);
      else expect(text).not.toContain("People in this workspace will see");
      await view.unmount();
    } finally {
      delete (client as Record<string, unknown>).listUserResourceAuthorities;
      delete (client as Record<string, unknown>).getWorkspace;
    }
  });
}

test("a message refused on someone else's personal machine says only its owner can start work there", async () => {
  session = ownerOnlySession;
  machinesResponse = {
    activeSandboxId: "owner-laptop",
    activeEpoch: 1,
    machines: [],
    sessionMachineAccess: {
      sandboxId: "owner-laptop",
      machineName: "Kari's laptop",
      ownerName: "Kari",
      isOwner: false,
      queuedTurnBlocked: true,
    },
  };
  const view = await renderComponent(createElement(Screen));
  await flush();
  expect(view.container.textContent).toContain("This message needs a different machine");
  expect(view.container.textContent).toContain("Only Kari can start new work there.");
  await view.unmount();
});

test("a message sent for the owner's other machine names it and runs it there, with no futile Try again", async () => {
  // Machine reads are cached per session, so this chat is a fresh one.
  session = {
    ...grantBlockedSession,
    id: "session-b",
    activeSandboxId: "laptop",
    admissionBlock: {
      reason: "personal_resource_grant_required",
      retryPolicy: "explicit_recheck",
      blockedAt: "2026-10-21T12:40:43Z",
    },
  };
  machinesResponse = {
    activeSandboxId: "laptop",
    activeEpoch: 1,
    machines: [
      { sandboxId: "server", name: "Home server", scope: "user", state: "online", active: false },
    ],
    sessionMachineAccess: {
      sandboxId: "laptop",
      machineName: "Laptop",
      ownerName: "Kari",
      isOwner: true,
      queuedTurnBlocked: false,
      queuedTurnNotApprovedHere: true,
      queuedTurnApprovedMachines: [{ sandboxId: "server", machineName: "Home server" }],
    },
  };
  const view = await renderComponent(createElement(Screen));
  await flush();
  expect(view.container.textContent).toContain("Your message is waiting for “Home server”");
  expect(view.container.textContent).toContain("this chat now runs on “Laptop”");
  expect(view.container.querySelector('button[aria-label="Try again"]')).toBeNull();
  const run = view.container.querySelector<HTMLButtonElement>(
    'button[aria-label="Run it on Home server"]',
  );
  expect(run).not.toBeNull();
  await actRun(async () => run!.click());
  await flush();
  // Moved; the server starts it there by itself, so nothing is resent.
  expect(resumes).toHaveLength(0);
  await view.unmount();
});

test("an answer that came too late is said once, with what the person typed", async () => {
  answerError = new AnswerNotUsedError("answered", ["blue"]);
  const typed = await renderScreen();
  await flush();
  expect(alerts).toEqual([
    ["This question was already answered. Your answer wasn't sent.", "You wrote: blue"],
  ]);
  await typed.view.unmount();

  alerts.length = 0;
  answerError = new AnswerNotUsedError("closed", []);
  const picked = await renderScreen();
  await flush();
  expect(alerts).toEqual([
    ["This question is no longer open. Your answer wasn't sent.", undefined],
  ]);
  await picked.view.unmount();

  // Other failures stay on the question's card.
  alerts.length = 0;
  answerError = new Error("offline");
  const other = await renderScreen();
  await flush();
  expect(alerts).toEqual([]);
  await other.view.unmount();
});

test("the packaged session view says it too, and drops the error", async () => {
  answerError = new AnswerNotUsedError("answered", ["blue"]);
  const view = await renderComponent(createElement(Screen, { view: "session-view" }));
  await flush();
  expect(alerts).toEqual([
    ["This question was already answered. Your answer wasn't sent.", "You wrote: blue"],
  ]);
  // Drawing the view again says nothing more.
  await view.rerender(createElement(Screen, { view: "session-view" }));
  await flush();
  expect(alerts).toHaveLength(1);
  await view.unmount();
});
