import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  createElement,
  useImperativeHandle,
  useReducer,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT,
  DECISION_CARDS_FIXTURE_WORKSPACES,
  type DecisionCardsFixture,
  type DecisionCardsFixtureScenario,
} from "../../react/src/testing/decision-cards-fixture";
import { clearToolReviewDrafts } from "../../react/src/tool-review-edit-model";
import { clearUnsentToolReviews } from "../../react/src/tool-review-unsent-model";
import {
  DECISION_CARD_ARRIVES_MS,
  DECISION_CARD_IN_PLACE_MS,
} from "../../react/src/decision-cards-model";
import {
  actRun,
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";
import type { DecisionStackStore } from "../src/decision-cards/index";

/*
 * The phone's stack of decision cards: what is on top, what each control
 * sends, what a swipe does, and undo. Bun cannot parse react-native's Flow
 * sources, so host components are DOM stand-ins and a swipe is played through
 * the gesture the card describes.
 */
type PanEvent = { absoluteX: number; velocityX: number };
/** What a card asks of the pan gesture, by the name of each builder call. */
type Pan = {
  enabled: boolean;
  maxPointers: number;
  hitSlop: { left: number };
  activeOffsetX: [number, number];
  failOffsetY: [number, number];
  onBegin: (event: PanEvent) => void;
  onStart: (event: PanEvent) => void;
  onUpdate: (event: PanEvent) => void;
  onEnd: (event: PanEvent, finished: boolean) => void;
  onTouchesDown?: (
    event: { allTouches: { absoluteX: number; absoluteY: number }[] },
    manager: { fail: () => void },
  ) => void;
};
type HostProps = {
  maxFontSizeMultiplier?: number;
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityElementsHidden?: boolean;
  pointerEvents?: string;
  scrollEnabled?: boolean;
  scrollsToTop?: boolean;
  onTouchStart?: () => void;
  onTouchEnd?: () => void;
  onTouchCancel?: () => void;
  style?: unknown;
  onLayout?: (event: {
    nativeEvent: { layout: { width: number; height: number; y?: number } };
  }) => void;
  onScroll?: (event: unknown) => void;
  onContentSizeChange?: (width: number, height: number) => void;
  ref?: Ref<{ scrollTo: (to: { y: number }) => void }>;
};
/** What asked how large it became. */
const layouts = new WeakMap<Element, NonNullable<HostProps["onLayout"]>>();

/** What scrolls, and where the app scrolled it to last. */
const scrolls = new WeakMap<Element, (y: number) => void>();
/** How tall what scrolls turned out. */
const contents = new WeakMap<Element, (height: number) => void>();
let scrolledTo: number | null = null;

/** The gesture of each card on screen, by the element around it. */
const pans = new WeakMap<Element, Pan>();
/** What typing in the field on screen calls. */
let typed: ((text: string) => void) | undefined;
const bottomPadding = (style: unknown): number | undefined =>
  [style]
    .flat(3)
    .map((each) => (each as { paddingBottom?: number } | null)?.paddingBottom)
    .findLast((each) => each !== undefined);
function host(tag: string) {
  return function Host(props: HostProps) {
    return createElement(
      tag,
      {
        ref: (node: Element | null) => {
          if (node && props.onLayout) layouts.set(node, props.onLayout);
        },
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "aria-hidden": props.accessibilityElementsHidden ? "true" : undefined,
        "data-untouchable": props.pointerEvents === "none" ? "" : undefined,
        // The deck's own page, and whether it scrolls.
        "data-page": props.scrollsToTop === false ? "" : undefined,
        "data-scrolls": props.scrollEnabled ? "" : undefined,
        "data-bottom": bottomPadding(props.style),
        "data-max-scale": props.maxFontSizeMultiplier,
        "data-grows": (props.style as { flexGrow?: number } | null)?.flexGrow || undefined,
        onTouchStart: props.onTouchStart,
        onTouchEnd: props.onTouchEnd,
        onTouchCancel: props.onTouchCancel,
        "data-direction": (props.style as { flexDirection?: string } | null)?.flexDirection,
      },
      props.children,
    );
  };
}
const Plain = host("div");
function Scroller(props: HostProps) {
  useImperativeHandle(props.ref, () => ({
    scrollTo: ({ y }) => {
      scrolledTo = y;
    },
  }));
  return createElement(
    "div",
    {
      "data-scroller": "",
      ref: (node: Element | null) => {
        if (!node || !props.onScroll) return;
        contents.set(node, (height) => props.onContentSizeChange?.(366, height));
        scrolls.set(node, (y) =>
          props.onScroll!({
            nativeEvent: {
              contentOffset: { x: 0, y },
              contentSize: { width: 366, height: 1_000 },
              layoutMeasurement: { width: 366, height: 400 },
            },
          }),
        );
      },
    },
    createElement(Plain, props),
  );
}
const announced: string[] = [];
const links: string[] = [];
/** Told when the app goes to the background or comes back. */
const appStates = new Set<(state: string) => void>();
const setApp = (state: string) =>
  actRun(() => {
    for (const each of appStates) each(state);
  });
/** Told when the phone's connection goes or comes back. */
const connections = new Set<(online: boolean) => void>();
/** The phone under the deck; every test starts on an iPhone with the keyboard down. */
let platform: "ios" | "android" = "ios";
const WINDOW = { width: 390, height: 844 };
/** How large the person has set text to be. */
let fontScale = 1;
let keyboard: { screenY: number; height: number } | undefined;
/** Told of the keyboard, by the name of what they listen for. */
const keyboardListeners = new Set<{ name: string; tell: () => void }>();
const backs: (() => boolean)[] = [];
/** Android's Back button: true when something on the screen took it. */
const pressBack = async () => {
  let taken = false;
  await actRun(() => {
    taken = backs.at(-1)?.() ?? false;
  });
  return taken;
};
const setKeyboard = (shown: typeof keyboard) =>
  actRun(() => {
    keyboard = shown;
    for (const { name, tell } of keyboardListeners) {
      if (!/Show$|Hide$/u.test(name) || name.endsWith(shown ? "Show" : "Hide")) tell();
    }
  });

mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("react-native", () => {
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean };
    onLayout?: HostProps["onLayout"];
    style?: unknown;
  }) {
    const style = typeof props.style === "function" ? props.style({ pressed: false }) : props.style;
    const fill = [style].flat(3).find((each) => each?.backgroundColor)?.backgroundColor;
    return createElement(
      "button",
      {
        ref: (node: Element | null) => {
          if (node && props.onLayout) layouts.set(node, props.onLayout);
        },
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "" : undefined,
        "data-fill": fill,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  function TextInput(props: {
    value?: string;
    onChangeText?: (text: string) => void;
    accessibilityLabel?: string;
  }) {
    typed = props.onChangeText;
    return createElement("textarea", {
      readOnly: true,
      value: props.value,
      "aria-label": props.accessibilityLabel,
    });
  }
  const none = { remove: () => {} };
  return {
    AccessibilityInfo: {
      addEventListener: () => none,
      announceForAccessibility: (words: string) => void announced.push(words),
      isReduceMotionEnabled: async () => true,
      isScreenReaderEnabled: async () => screenReaderOn,
      sendAccessibilityEvent: () => {},
    },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Alert: { alert: () => {} },
    Animated: {
      View: host("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    AppState: {
      addEventListener: (_name: string, listener: (state: string) => void) => {
        appStates.add(listener);
        return { remove: () => void appStates.delete(listener) };
      },
      currentState: "active",
    },
    BackHandler: {
      addEventListener: (_name: string, onBack: () => boolean) => {
        backs.push(onBack);
        return { remove: () => void backs.splice(backs.indexOf(onBack), 1) };
      },
    },
    Dimensions: { get: () => ({ width: 390, height: 844 }) },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    FlatList: host("div"),
    Image: host("img"),
    Keyboard: {
      dismiss: () => {},
      addListener: (name: string, tell: () => void) => {
        const listener = { name, tell };
        keyboardListeners.add(listener);
        return { remove: () => void keyboardListeners.delete(listener) };
      },
      metrics: () => keyboard,
    },
    KeyboardAvoidingView: host("div"),
    Linking: { openURL: async (url: string) => void links.push(url) },
    Modal: host("div"),
    PixelRatio: { get: () => 3, getFontScale: () => 1, roundToNearestPixel: (n: number) => n },
    Platform: {
      get OS() {
        return platform;
      },
      constants: { reactNativeVersion: { major: 0, minor: 87 } },
      select: (options: Record<string, unknown>) => options[platform] ?? options.default,
    },
    Pressable,
    ScrollView: Scroller,
    Share: { share: async () => ({}) },
    StatusBar: { currentHeight: 24 },
    TurboModuleRegistry: { get: () => ({ getConstants: () => ({ isEdgeToEdge: true }) }) },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Text: host("span"),
    TextInput: Object.assign(TextInput, { State: { currentlyFocusedInput: () => null } }),
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale }),
    View: host("div"),
  };
});
mock.module("react-native-svg", () => {
  const nothing = () => null;
  const Svg = (props: { children?: ReactNode }) => createElement("i", null, props.children);
  return {
    default: Svg,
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
mock.module("react-native-gesture-handler", () => ({
  Gesture: {
    Pan: () => {
      const pan: Record<string, unknown> = {};
      const builder: unknown = new Proxy(pan, {
        get: (target, name: string) =>
          name === "described"
            ? target
            : (value: unknown) => {
                target[name] = value;
                return builder;
              },
      });
      return builder;
    },
  },
  GestureDetector: (props: { gesture: { described: Pan }; children: ReactNode }) =>
    createElement(
      "div",
      {
        "data-card": "",
        ref: (element: Element | null) => {
          if (element) pans.set(element, props.gesture.described);
        },
      },
      props.children,
    ),
}));
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
const curve = () => (value: number) => value;
mock.module("react-native-reanimated", () => ({
  default: { View: host("div"), Text: host("span"), ScrollView: host("div") },
  cancelAnimation: () => undefined,
  createAnimatedComponent: () => () => null,
  Easing: { bezier: curve, cubic: curve(), inOut: curve, linear: curve(), out: curve },
  Extrapolation: { CLAMP: "clamp" },
  // Where the agent's own HTML stands on the screen.
  measure: () => ({ pageX: 32, pageY: 200, width: 326, height: 160, x: 0, y: 0 }),
  useAnimatedRef: () => useState(() => ({ current: null }))[0],
  FadeIn: layoutAnimation,
  FadeInUp: layoutAnimation,
  FadeOut: layoutAnimation,
  interpolate: () => 0,
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  LinearTransition: layoutAnimation,
  ReduceMotion: { Never: "never", System: "system" },
  runOnJS: (run: unknown) => run,
  useAnimatedKeyboard: () => ({ state: { value: 4 }, height: { value: 0 } }),
  useAnimatedProps: () => ({}),
  useAnimatedReaction: () => undefined,
  useAnimatedStyle: () => ({}),
  useDerivedValue: (value: () => unknown) => ({ value: value() }),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => useState(() => ({ value }))[0],
  withRepeat: (value: unknown) => value,
  withSpring: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
// Its rows are read as they are; dragging the sheet has its own tests.
mock.module("../src/timeline/sheet", () => ({
  BottomSheet: (props: { open: boolean; children?: ReactNode }) =>
    props.open ? createElement("section", { "data-sheet": "" }, props.children) : null,
  BottomSheetScrollView: host("div"),
}));
// No storage on this machine: pictures are drawn from their links.
mock.module("expo-file-system", () => ({ Directory: null, File: null, Paths: {} }));
/** What the full-screen viewer was last given. */
let viewer: { visible: boolean; index: number; images: readonly { alt: string }[] };
mock.module("../src/timeline/image-viewer", () => ({
  NativeImageViewer: (props: typeof viewer) => {
    viewer = props;
    return null;
  },
}));

/** The web view of each card with its own HTML, by the card's title. */
type WebPage = {
  html: string;
  tell: (message: unknown) => void;
  /** The phone ends its process. */
  end: () => void;
  /** Asks to go somewhere, as a link or a script does. */
  go: (url: string) => boolean;
};
const pages = new Map<string, WebPage>();
let screenReaderOn = false;
mock.module("react-native-webview", () => ({
  WebView: (props: {
    source: { html: string };
    accessibilityLabel: string;
    onMessage: (event: { nativeEvent: { data: string } }) => void;
    onContentProcessDidTerminate: () => void;
    onShouldStartLoadWithRequest: (request: { url: string; navigationType: string }) => boolean;
  }) => {
    pages.set(props.accessibilityLabel, {
      html: props.source.html,
      tell: (message) => props.onMessage({ nativeEvent: { data: JSON.stringify(message) } }),
      end: props.onContentProcessDidTerminate,
      go: (url) => props.onShouldStartLoadWithRequest({ url, navigationType: "other" }),
    });
    return createElement("div", { "data-web-view": props.accessibilityLabel });
  },
}));

registerDom({ clock: "virtual" });

const { OpenGeniReactNativeProvider } = await import("../src/environment");
const { NativeDecisionDeck, useNativeDecisionStackStore } =
  await import("../src/decision-cards/index");
const { choicePictureHeight } = await import("../src/decision-cards/body");
const { renderDecisionCardHtml } = await import("../src/decision-cards/html");

function adapters(storage: Map<string, string>): OpenGeniReactNativeAdapters {
  return {
    lifecycle: { currentState: () => "active", subscribe: () => () => undefined },
    network: {
      subscribe: (listener) => {
        connections.add(listener);
        return () => void connections.delete(listener);
      },
    },
    persistence: {
      hydrate: async () => undefined,
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
      removeItem: (key) => void storage.delete(key),
      clear: () => storage.clear(),
      flush: async () => undefined,
      invalidate: async () => undefined,
    },
    // Not the global one, which the environment points back here.
    crypto: { randomUUID: () => randomUUID(), sha256Hex: async () => "00".repeat(32) },
    files: {
      pickDocuments: async () => [],
      pickImages: async () => [],
      readBytes: async () => new Uint8Array(),
    },
    fetch: globalThis.fetch,
  };
}

const SILENT = {
  available: false,
  status: "idle",
  error: null,
  durationSeconds: 0,
  level: null,
  maxDurationSeconds: null,
  hasSavedRecording: false,
  start: () => {},
  stop: () => {},
  cancel: () => {},
  retry: () => {},
  clearError: () => {},
} as const;

let mounted: RenderedComponent;
let fixture: DecisionCardsFixture;
let voice: Partial<Record<keyof typeof SILENT, unknown>>;
let focused: boolean;
/** Whether the app has a web view for the agent's own HTML. */
let drawsHtml: boolean;
let store: DecisionStackStore;
/** Whether the person has allowed what an answer needs; null in an app that asks for nothing. */
let allowed: boolean | null;
/** The question on screen: what each press waits for. */
const asked: ((allows: boolean) => void)[] = [];
const answerAsked = async (allows: boolean) => {
  expect(asked.length).toBeGreaterThan(0);
  allowed = allows;
  await actRun(() => {
    for (const tell of asked.splice(0)) tell(allows);
  });
  await flush(1);
};
/** What was said, written down on the card on screen. */
let writtenDown: (text: string) => void;
let storage: Map<string, string>;
const opened: string[] = [];
/** What else the inbox has, or null when there is nothing. */
let also: { label: string; onPress: () => void } | null = null;
const copied: string[] = [];
/** Over a chat: how often it was closed, or null in the inbox. */
let closed: number | null = null;
let drawAgain: () => void;
const comesInFront = (front: boolean) =>
  actRun(() => {
    focused = front;
    drawAgain();
  });

function Deck() {
  drawAgain = useReducer((count: number) => count + 1, 0)[1];
  const mine = useNativeDecisionStackStore({
    client: fixture.client,
    subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
  });
  if (!mine) return null;
  store = mine;
  return createElement(NativeDecisionDeck, {
    store,
    client: fixture.client,
    subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
    markdownFor: () => (text: string) => text,
    workspaceName: (id: string) =>
      DECISION_CARDS_FIXTURE_WORKSPACES.find((each) => each.id === id)?.name ?? null,
    onOpenChat: (card: { id: string }) => void opened.push(card.id),
    onCopy: (words: string) => void copied.push(words),
    useVoice: (input: { setValue: (text: string) => void }) => {
      writtenDown = input.setValue;
      return { ...SILENT, ...voice };
    },
    focused,
    ...(drawsHtml ? { renderHtml: renderDecisionCardHtml } : {}),
    ...(allowed === null ? {} : { permission: PERMISSION }),
    ...(also ? { also } : {}),
    ...(closed === null ? {} : { chat: { onClose: () => void (closed! += 1) } }),
  } as never);
}
const PERMISSION = {
  missing: () => allowed === false,
  ask: () => new Promise<boolean>((resolve) => void asked.push(resolve)),
};
async function open(
  scenario?: Parameters<typeof createDecisionCardsFixture>[0]["scenario"],
  prepare?: (client: typeof fixture.client) => void,
) {
  fixture = createDecisionCardsFixture({ scenario, pictures: { "usage-a": "a", "usage-b": "b" } });
  prepare?.(fixture.client);
  const environment = adapters(storage);
  mounted = await renderComponent(
    <OpenGeniReactNativeProvider adapters={environment}>
      <Deck />
    </OpenGeniReactNativeProvider>,
  );
  await flush(600);
}

/** What an approval does is read after the card itself. */
async function openApproval(prepare?: (client: typeof fixture.client) => void) {
  await open("approval", prepare);
  await flush(600);
}

async function close() {
  await mounted.unmount();
  // The environment gives the page its own window and document back later.
  await flush(1);
}

const visible = (element: Element) => !element.closest('[aria-hidden="true"]');
const text = () =>
  [...mounted.container.querySelectorAll("span, textarea")]
    .filter(visible)
    .map((each) => each.textContent)
    .join("\n");
const fixtureId = (kind: string) =>
  store.getSnapshot().everywhere.find((card) => card.request?.kind === kind)!.id;
const buttons = (within: ParentNode = mounted.container) =>
  [...within.querySelectorAll("button")].filter(visible);
/** Its name as a screen reader says it; numbers keep their word on one line. */
const nameOf = (each: Element) =>
  (each.getAttribute("aria-label") ?? each.textContent ?? "").replaceAll("\u00a0", " ").trim();
const button = (label: string) => {
  const named = buttons().filter((each) => nameOf(each) === label);
  // The button that answers with a choice says the choice's own words, as its row does.
  return named.find((each) => each.dataset.role !== "radio") ?? named[0];
};
/** A finger that comes down on it now; nothing happens where touches go through. */
const tapNow = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`No button ${label} in: ${buttons().map(nameOf)}`);
  if (!target.closest("[data-untouchable]")) await actRun(() => target.click());
};
/** The card on top has stood in its place long enough for a press to count. */
const settled = () => flush(DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS);
const tap = async (label: string) => {
  const target = button(label);
  if (!target || target.closest("[data-card]")) await settled();
  await tapNow(label);
};
/** The card that can be reached: the only one that takes a swipe. */
const topCard = () =>
  [...mounted.container.querySelectorAll("[data-card]")].find((each) =>
    visible(each.firstElementChild!),
  )!;
/** Where the cards begin on the screen. */
const CARD_LEFT = 12;
/** Plays a finger over the card on top; false when it was never a swipe. */
const drag = async (
  dx: number,
  options: { from?: number; vx?: number; dy?: number; cancelled?: boolean } = {},
) => {
  await settled();
  const pan = pans.get(topCard())!;
  const from = options.from ?? 200;
  const at = (x: number): PanEvent => ({
    absoluteX: from + x,
    velocityX: (options.vx ?? 0) * 1000,
  });
  if (!pan.enabled || from < CARD_LEFT - pan.hitSlop.left) return false;
  await act(async () => pan.onBegin(at(0)));
  const dy = options.dy ?? 0;
  if (dy < pan.failOffsetY[0] || dy > pan.failOffsetY[1]) return false;
  if (dx > pan.activeOffsetX[0] && dx < pan.activeOffsetX[1]) return false;
  await act(async () => {
    pan.onStart(at(Math.sign(dx) * 30));
    pan.onUpdate(at(dx));
  });
  await act(async () => pan.onEnd(at(dx), !options.cancelled));
  return true;
};

beforeEach(() => {
  closed = null;
  storage = new Map();
  platform = "ios";
  keyboard = undefined;
  voice = {};
  focused = true;
  drawsHtml = true;
  allowed = null;
  asked.length = 0;
  pages.clear();
  opened.length = 0;
  links.length = 0;
  copied.length = 0;
  announced.length = 0;
  scrolledTo = null;
  clearToolReviewDrafts();
  clearUnsentToolReviews();
});
afterEach(async () => {
  await close();
});

const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";
const USAGE = "Which Usage page should the phone get?";

/** The agent changes the card on screen, and the phone hears of it. */
const change = async (id: string, over: Parameters<DecisionCardsFixture["change"]>[1]) => {
  fixture.change(id, over);
  await actRun(() => void store.refresh());
  await flush(600);
};
const CHANGED = "This card changed. Take another look.";
const LOST = "Your answer wasn't used";
const CHANGED_FIRST = "The agent changed the card first. It waits for you again.";
const DELETE = "Delete the message store instead?";

describe("the stack of decision cards on a phone", () => {
  test("spoken words stay on a card the agent changed while they were written down", async () => {
    voice = { available: true, status: "recording" };
    await open();
    await tap("Speak your answer");
    await tap("Send");
    await change("merge", { title: DELETE });
    await actRun(() => writtenDown("Yes, go ahead"));
    expect(topCard().textContent).toContain(DELETE);
    // One line beside the words, which are still in the field.
    expect(text()).toContain(`${LOST}. ${CHANGED_FIRST}`);
    expect(button("Copy my words")).toBeUndefined();
    expect(announced).toContain(`${LOST}. ${CHANGED_FIRST}`);
    await flush(20_000);
    expect(fixture.answers).toEqual([]);
    voice = { available: true, status: "idle" };
    await tap("Cancel");
    await tap("Say what you want");
    expect(mounted.container.querySelector("textarea")!.value).toBe("Yes, go ahead");
  });

  test("spoken words go out once sent, and not when the panel was closed or never sent", async () => {
    voice = { available: true, status: "recording" };
    await open();
    await tap("Speak your answer");
    // The recording reached its end by itself.
    await actRun(() => writtenDown("Half a sentence"));
    expect(topCard().textContent).toContain(MERGE);
    await tap("Send");
    await tap("Cancel");
    await actRun(() => writtenDown("Half a sentence more"));
    expect(topCard().textContent).toContain(MERGE);
    await tap("Speak your answer");
    await tap("Send");
    await actRun(() => writtenDown("Merge it tonight"));
    expect(topCard().textContent).toContain(USAGE);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([
      { answer: "words", text: "Merge it tonight", revision: 1 },
    ]);
  });

  test("words said about one card never answer the next one", async () => {
    voice = { available: true, status: "recording" };
    await open();
    await tap("Speak your answer");
    await tap("Send");
    await change("merge", { state: "withdrawn" });
    expect(topCard().textContent).toContain(USAGE);
    // The panel was the other card's.
    expect(button("What's left")).toBeDefined();
    await actRun(() => writtenDown("Yes, go ahead"));
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
  });

  test("an old pick isn't selected on a changed card", async () => {
    await open("choose");
    const night = "Tonight at 03:00";
    await tap(`${night}, About 30 people online`);
    expect(button(night)).toBeDefined();
    await change("move", { title: "Which server should go first?" });
    expect(button("Pick one first")!.disabled).toBe(true);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
  });

  test("a swipe that began before the card changed answers nothing", async () => {
    await open();
    const pan = () => pans.get(topCard())!;
    await act(async () => {
      pan().onBegin({ absoluteX: 200, velocityX: 0 });
      pan().onStart({ absoluteX: 230, velocityX: 0 });
      pan().onUpdate({ absoluteX: 330, velocityX: 0 });
    });
    await change("merge", { title: DELETE });
    await act(async () => pan().onEnd({ absoluteX: 330, velocityX: 0 }, true));
    expect(topCard().textContent).toContain(DELETE);
    expect(text()).toContain(CHANGED);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    // The card is back in its place, so a short drag from there says nothing.
    expect(await drag(60)).toBe(true);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    // Taken hold of as it is now, it answers.
    expect(await drag(120)).toBe(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes", revision: 2 }]);
  });

  test("leaving the app sends at once, and what couldn't go out goes when it is back", async () => {
    await open();
    await tap("Merge");
    await setApp("background");
    await flush(500);
    expect(fixture.answers).toHaveLength(1);
    fixture.setOnline(false);
    await tap("What's left");
    await setApp("background");
    await flush(500);
    expect(text()).toContain("not sent yet");
    fixture.setOnline(true);
    await actRun(() => {
      for (const each of connections) each(true);
    });
    await flush(500);
    expect(fixture.answers).toHaveLength(2);
    fixture.setOnline(false);
    await tap("Send it");
    await setApp("background");
    await flush(500);
    fixture.setOnline(true);
    await setApp("active");
    await flush(500);
    expect(fixture.answers).toHaveLength(3);
  });

  test("shows one card with what waiting costs, and only that one is reachable", async () => {
    await open();
    expect(text()).toContain(MERGE);
    expect(text()).toContain("About 40 messages a day keep disappearing.");
    expect(text()).not.toContain(USAGE);
    expect(button("8 cards are waiting. Show all cards")).toBeDefined();
  });

  test("a tap answers, the next card comes up, and it is sent once after five seconds", async () => {
    await open();
    await tap("Merge");
    expect(text()).toContain(USAGE);
    expect(announced).toEqual(["You: Merge"]);
    expect(button("Undo")).toBeDefined();
    await flush(4_000);
    expect(fixture.answers).toEqual([]);
    await flush(2_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes" }]);
    expect(button("Undo")).toBeUndefined();
  });

  test("the button the agent suggests stands out, and neither moves", async () => {
    const fills = () => ({
      yes: button("Merge")!.dataset.fill,
      no: button("Don't merge")!.dataset.fill,
    });
    await open();
    const { yes: filled, no: plain } = fills();
    expect(filled).not.toBe(plain);
    const { id } = store.getSnapshot().current!;
    // Said in words alone, it changes nothing.
    await change(id, { suggestion: { pick: "Don't merge." } });
    expect(fills()).toEqual({ yes: filled, no: plain });
    const order = () => buttons().map(nameOf);
    const before = order();
    await change(id, { suggestedChoiceId: "no" });
    expect(fills()).toEqual({ yes: plain, no: filled });
    expect(order()).toEqual(before);
    await tap("Merge");
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes" }]);
  });

  test("undo brings the card back and sends nothing", async () => {
    await open();
    await tap("Don't merge");
    await tap("Undo");
    expect(text()).toContain(MERGE);
    expect(button("8 cards are waiting. Show all cards")).toBeDefined();
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
  });

  test("a swipe right says yes and left says no; a short one does nothing", async () => {
    await open();
    expect(await drag(8)).toBe(false);
    expect(await drag(60)).toBe(true);
    expect(text()).toContain(MERGE);
    // The phone took the finger away, for a call or the app switcher.
    expect(await drag(200, { cancelled: true })).toBe(true);
    expect(text()).toContain(MERGE);
    await drag(120);
    expect(text()).toContain(USAGE);
    // A flick doesn't have to go far, if it goes the way the card did.
    await drag(-60, { vx: 1.2 });
    expect(text()).toContain(USAGE);
    await drag(-60, { vx: -1.2 });
    await flush(6_000);
    expect(fixture.answers.map((each) => each.answer)).toEqual(["yes", "no"]);
  });

  test("scrolling and the screen's edge never start a swipe", async () => {
    await open();
    expect(await drag(120, { dy: 60 })).toBe(false);
    expect(await drag(120, { from: 10 })).toBe(false);
    expect(text()).toContain(MERGE);
  });

  test("a choice picked beforehand says it is the agent's suggestion", async () => {
    await open();
    await tap("Merge");
    expect(button("What's left, Recommended, One number")!.dataset.checked).toBe("");
    expect(text()).toContain("Recommended · One number");
    expect(button("Day by day, A chart")!.dataset.checked).toBeUndefined();
  });

  test("a choice's picture leaves room for its name on every phone", () => {
    // Not laid out yet, a tall phone, a small one, and one with hardly any room.
    expect([0, 520, 342, 200, 2_000].map(choicePictureHeight)).toEqual([420, 224, 120, 120, 420]);
  });

  test("a picture opens as itself, also when another one couldn't load", async () => {
    await open(undefined, (client) => {
      const read = client.createFileDownloadUrl;
      client.createFileDownloadUrl = async (workspaceId, fileId) => {
        if (fileId === "usage-a") throw new Error("No network");
        return await read(workspaceId, fileId);
      };
    });
    await tap("Merge");
    await tap("See large: Usage page with a bar for each day");
    expect(viewer.visible).toBe(true);
    expect(viewer.images.map((image) => image.alt)).toEqual([
      "Usage page with one large number, 62% left",
      "Usage page with a bar for each day",
    ]);
    expect(viewer.index).toBe(1);
  });

  test("without a suggestion nothing is picked, and the button waits for a choice", async () => {
    await open("choose");
    const night = "Tonight at 03:00";
    expect(text()).not.toContain("Recommended");
    expect(buttons().filter((each) => each.dataset.checked === "")).toEqual([]);
    expect(button("Pick one first")!.disabled).toBe(true);
    expect(text()).not.toContain("Swipe right");
    // Dragged right, it comes back instead of leaving.
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    await tap(`${night}, About 30 people online`);
    expect(button(night)!.disabled).toBe(false);
  });

  test("a card that only words can answer has no yes button, and a swipe right does nothing", async () => {
    await open("words");
    // The hint is for the eyes only, so text() leaves it out.
    const hinted = () => /Swipe [^”]*”/u.exec(mounted.container.textContent!)?.[0];
    expect(button("Yes")).toBeUndefined();
    expect(hinted()).toBeUndefined();
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    await tap("Your answer");
    await actRun(() => typed!("Storgata 5, the back door"));
    await tap("Send");
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "words", text: "Storgata 5, the back door" }]);
    // The next one can be turned down.
    expect(button("Yes")).toBeUndefined();
    expect(hinted()).toBe("Swipe left for “Only the logo”");
    await drag(-120);
    await flush(6_000);
    expect(fixture.answers.at(-1)).toMatchObject({ answer: "no" });
  });

  test("the picked choice is what the button, the swipe and the answer say", async () => {
    await open();
    await tap("Merge");
    await tap("Day by day, A chart");
    expect(button("Day by day, A chart")!.dataset.checked).toBe("");
    await tap("Day by day");
    await flush(6_000);
    expect(fixture.answers.at(-1)).toMatchObject({ answer: "choice", choiceId: "b" });
  });

  /** Lays out the card on top: what shows of it, and where its choices are in it. */
  const layOut = (
    view: number,
    group: [y: number, height: number],
    rows: [y: number, height: number][],
  ) =>
    actRun(() => {
      const tell = (node: Element, y: number, height: number) =>
        layouts.get(node)!({ nativeEvent: { layout: { width: 326, y, height } } });
      const choices = topCard().querySelector('[data-role="radiogroup"]')!;
      tell(choices.closest("[data-scroller]")!.firstElementChild!, 0, view);
      tell(choices, ...group);
      choices
        .querySelectorAll('[data-role="radio"]')
        .forEach((row, index) => tell(row, ...rows[index]!));
    });
  const scrollCard = (y: number) =>
    actRun(() => scrolls.get(topCard().querySelector("[data-scroller]")!)!(y));

  const NIGHT = "Tonight at 03:00";

  test("a swipe right brings up the choices until the one it would send has been on screen", async () => {
    await open("choose");
    // The second is under the fold: 18 to the card's words, 300 to the choices.
    await layOut(
      400,
      [300, 120],
      [
        [0, 48],
        [56, 64],
      ],
    );
    await tap(`${NIGHT}, About 30 people online`);
    // The button names it, so it may answer at once.
    expect(button(NIGHT)!.disabled).toBe(false);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    // Both, with room under them.
    expect(scrolledTo).toBe(18 + 300 + 120 + 12 - 400);
    await scrollCard(scrolledTo!);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: "night" }]);
  });

  test("with choices taller than the card, a swipe right brings up the one it would send", async () => {
    await open("choose");
    await layOut(
      200,
      [300, 400],
      [
        [0, 48],
        [340, 60],
      ],
    );
    await tap(`${NIGHT}, About 30 people online`);
    await drag(120);
    expect(scrolledTo).toBe(18 + 300 + 340 + 60 + 12 - 200);
    // Scrolled past on the way counts: it has been there.
    await scrollCard(scrolledTo!);
    await scrollCard(0);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: "night" }]);
  });

  /** How much of the card on top shows, and how tall what it says is. */
  const fill = (view: number, content: number) =>
    actRun(() => {
      const scroller = topCard().querySelector("[data-scroller]")!;
      layouts.get(scroller.parentElement!)!({
        nativeEvent: { layout: { width: 366, height: view } },
      });
      contents.get(scroller)!(content);
    });

  test("a line above the buttons says what is below the card's edge, until its end has been there", async () => {
    await open("choose");
    // The first is what the button names; the second is under the edge, and so are both from 0.
    await layOut(371, [300, 120], ROWS);
    await fill(400, 700);
    // Its day is counted from today, so the name is read from the row.
    const names = buttons().map(nameOf);
    await tap(names.find((name) => name.endsWith("2 people were online last time"))!);
    expect(button("1 more choice below")).toBeDefined();
    expect(button("More below")).toBeUndefined();
    await scrollCard(120);
    expect(button("1 more choice below")).toBeUndefined();
    // A press shows what comes next, with what stood last still there.
    await tap("More below");
    expect(scrolledTo).toBe(300);
    await scrollCard(80);
    await tap("More below");
    expect(scrolledTo).toBe(300);
    await scrollCard(300);
    expect(button("More below")).toBeUndefined();
    await scrollCard(0);
    expect(button("1 more choice below")).toBeUndefined();
    // The agent wrote something else, which hasn't been on screen.
    await change("move", { body: "Everything is down for forty minutes." });
    expect(button("1 more choice below")).toBeDefined();
    // What it says keeps the room where there is little.
    await fill(140, 700);
    expect(button("1 more choice below")).toBeUndefined();
  });

  test("an end that shows only while the page takes its size hasn't been seen", async () => {
    await open("questions");
    // All of it fits while the sheet opens, and then not.
    await fill(720, 700);
    expect(button("More below")).toBeUndefined();
    await fill(660, 700);
    expect(button("More below")).toBeDefined();
    // It stands there long enough to be read: the keyboard then takes room without a word of it.
    await fill(720, 700);
    await flush(600);
    await fill(660, 700);
    expect(button("More below")).toBeUndefined();
  });

  test("the next question begins at its top, and says again that it goes on", async () => {
    await open("questions");
    await fill(400, 700);
    expect(button("More below")).toBeDefined();
    await scrollCard(300);
    expect(button("More below")).toBeUndefined();
    await tap("On Monday");
    scrolledTo = -1;
    await tap("Next");
    // As tall as the one before.
    expect(topCard().textContent).toContain("Who should get it?");
    expect(scrolledTo).toBe(0);
    expect(button("More below")).toBeDefined();
  });

  test("the suggestion stands before the text, and what waiting does after it", async () => {
    await open("choose");
    await change("move", {
      body: "It takes four minutes.",
      suggestion: { pick: "Sunday", downside: "Someone has to be up." },
      ifYouWait: "Nothing breaks.",
    });
    const said = topCard().textContent!;
    const order = ["Someone has to be up.", "It takes four minutes.", "If you wait"];
    const at = order.map((each) => said.indexOf(each));
    expect(at).toEqual([...at].sort((one, other) => one - other));
    expect(at).not.toContain(-1);
    expect(said.indexOf("I recommend")).toBeLessThan(at[0]!);
  });

  const REWRITTEN = "Now, and delete the old one";
  const rewrite = (body: string) =>
    change("move", {
      body,
      suggestedChoiceId: "night",
      choices: [
        { id: "sun", label: "Sunday at 06:00" },
        { id: "night", label: REWRITTEN },
      ],
    });
  const ROWS: [number, number][] = [
    [0, 48],
    [56, 64],
  ];

  test("a choice the agent rewrote and moved off the screen isn't sent before it has been there", async () => {
    await open("choose");
    await layOut(400, [100, 120], ROWS);
    await flush(1_000);
    await rewrite("Everything is down for forty minutes. ".repeat(20));
    expect(topCard().textContent).toContain(REWRITTEN);
    // Drawn, but the rows have yet to say that they are further down now.
    await layOut(400, [900, 120], ROWS);
    await flush(1_000);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    expect(scrolledTo).toBe(18 + 900 + 120 + 12 - 400);
    await scrollCard(scrolledTo!);
    await flush(1_000);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: "night" }]);
  });

  test("a choice the agent rewrote where it stood can be sent, though its row never says so", async () => {
    await open("choose");
    await layOut(400, [100, 120], ROWS);
    await flush(1_000);
    await rewrite("Everything is down for forty minutes.");
    expect(topCard().textContent).toContain(REWRITTEN);
    await flush(1_000);
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: "night" }]);
  });

  test("written words are sent as they are, and stay on the card until then", async () => {
    await open();
    await tap("Say what you want");
    const field = () => mounted.container.querySelector("textarea")!;
    expect(button("Send")!.disabled).toBe(true);
    await actRun(() => typed!("Merge it, but tell support first"));
    // A swipe must not send a plain yes over the words.
    expect(await drag(120)).toBe(false);
    // The hint is for the eyes only, so text() leaves it out.
    const hinted = () => mounted.container.textContent!.includes("Swipe right for");
    expect(hinted()).toBe(false);
    await tap("Close");
    expect(hinted()).toBe(true);
    await tap("Say what you want");
    expect(field().value).toBe("Merge it, but tell support first");
    await tap("Send");
    await flush(6_000);
    expect(fixture.answers).toMatchObject([
      { answer: "words", text: "Merge it, but tell support first" },
    ]);
  });

  test("on Android, Back closes what is open on the card, one step at a time", async () => {
    platform = "android";
    await open();
    // Nothing is open: Back belongs to the screen.
    expect(await pressBack()).toBe(false);
    await tap("Later");
    await tap("Another day");
    expect(text()).not.toContain("Bring it back");
    expect(await pressBack()).toBe(true);
    expect(text()).toContain("Bring it back");
    expect(await pressBack()).toBe(true);
    expect(button("Merge")).toBeDefined();
    expect(await pressBack()).toBe(false);
    // What was written stays on the card.
    await tap("Say what you want");
    await actRun(() => typed!("After lunch"));
    expect(await pressBack()).toBe(true);
    expect(button("Merge")).toBeDefined();
    await tap("Say what you want");
    expect(text()).toContain("After lunch");
    expect(fixture.answers).toHaveLength(0);
  });

  test("another screen in front keeps Android's Back to itself", async () => {
    platform = "android";
    focused = false;
    await open();
    await tap("Later");
    expect(await pressBack()).toBe(false);
  });

  test("Back stops a recording, but one that couldn't be written down is kept", async () => {
    platform = "android";
    const calls: string[] = [];
    voice = {
      available: true,
      status: "recording",
      cancel: () => void calls.push("cancel"),
      start: () => void calls.push("start"),
    };
    await open();
    await tap("Speak your answer");
    calls.length = 0;
    expect(await pressBack()).toBe(true);
    expect(calls).toEqual(["cancel"]);
    await close();
    calls.length = 0;
    voice = { ...voice, status: "error", hasSavedRecording: true };
    await open();
    await tap("Speak your answer");
    expect(button("Try again")).toBeDefined();
    expect(await pressBack()).toBe(true);
    await tap("Speak your answer");
    expect(button("Try again")).toBeDefined();
    // Neither thrown away nor recorded over.
    expect(calls).toEqual([]);
  });

  test("the card ends above Android's keyboard while it is up", async () => {
    platform = "android";
    await open();
    // The innermost padded box around every card is the column that holds them.
    const room = () =>
      Number(topCard().closest<HTMLElement>("[data-bottom]")?.getAttribute("data-bottom"));
    expect(room()).toBe(4);
    await setKeyboard({ screenY: 534, height: 310 });
    expect(room()).toBe(WINDOW.height - 534 + 8);
    await setKeyboard(undefined);
    expect(room()).toBe(4);
  });

  test("Later puts the card away without telling the agent anything", async () => {
    await open();
    await tap("Later");
    await actRun(() =>
      buttons()
        .find((each) => each.textContent?.startsWith("In a week"))!
        .click(),
    );
    expect(text()).toContain(USAGE);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    expect(button("7 cards are waiting. Show all cards")).toBeDefined();
  });

  test("Dismiss takes the card away and tells the agent it got no answer", async () => {
    await open();
    await tap("Dismiss");
    expect(text()).toContain(USAGE);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "seen" }]);
    expect(button("7 cards are waiting. Show all cards")).toBeDefined();
  });

  test("words that were begun are still there after Later, a button and Undo", async () => {
    await open();
    const field = () => mounted.container.querySelector("textarea")!.value;
    const begin = async () => {
      await tap("Say what you want");
      await actRun(() => typed!("Not before Mon"));
      await tap("Close");
    };
    await begin();
    await tap("Merge");
    expect(text()).toContain("You: Merge. Not before Mon");
    // VoiceOver says what goes out, too.
    expect(announced).toEqual(["You: Merge. Not before Mon"]);
    await tap("Undo");
    expect(topCard().textContent).toContain(MERGE);
    // The card shows them before it is opened, so nobody writes them again.
    expect(button("Say what you want")!.textContent).toBe("Not before Mon");
    await tap("Say what you want");
    expect(field()).toBe("Not before Mon");
    await tap("Close");
    await tap("Later");
    await actRun(() =>
      buttons()
        .find((each) => each.textContent?.startsWith("In a week"))!
        .click(),
    );
    expect(text()).toContain(USAGE);
    // The next card's field is its own.
    await tap("Say what you want");
    expect(field()).toBe("");
    await tap("Close");
    await tap("Undo");
    await tap("Say what you want");
    expect(field()).toBe("Not before Mon");
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    // Left on the card, they go with the button.
    await tap("Close");
    await tap("Merge");
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes", text: "Not before Mon" }]);
  });

  test("an answer given without a connection is kept and sent once it is back", async () => {
    await open("offline");
    await tap("Merge");
    // The five seconds to undo are not a missing connection.
    expect(text()).not.toContain("not sent yet");
    await flush(20_000);
    expect(text()).toContain("1\u00a0not sent yet. It goes out when you're online.");
    expect(fixture.answers).toEqual([]);
    expect([...storage.values()].join()).toContain('"yes"');
    await close();

    const kept = storage;
    await open();
    expect(storage).toBe(kept);
    await flush(10_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes" }]);
    expect(text()).toContain(USAGE);
    expect(text()).not.toContain("not sent yet");
  });

  test("an answer that didn't count says so, and gives the words back", async () => {
    await open("answered-elsewhere");
    const words = "Only after the backup has finished tonight.";
    await tap("Say what you want");
    await actRun(() => typed!(words));
    await tap("Close");
    await tap("Merge");
    await flush(6_000);
    // What it was about, what they gave, and what happened instead.
    expect(topCard().textContent).toContain(USAGE);
    for (const each of [
      MERGE,
      LOST,
      "You: Merge",
      "Jonas Lie answered it first: “Not before Monday”",
      words,
    ]) {
      expect(text()).toContain(each);
    }
    expect(announced).toContain(`${LOST}. Jonas Lie answered it first: “Not before Monday”`);
    await tap("Copy my words");
    expect(copied).toEqual([words]);
    expect(button("Copied")).toBeDefined();

    // It waits while they write about another card, and stays until put away.
    await setKeyboard({ screenY: 500, height: 344 });
    expect(text()).not.toContain(LOST);
    await setKeyboard(undefined);
    await flush(60_000);
    expect(text()).toContain(LOST);
    await tap("Close");
    await flush(600);
    expect(text()).not.toContain(LOST);
  });

  test("a double press on Dismiss puts away one of two notices", async () => {
    await open("answered-elsewhere");
    await tap("Merge");
    await flush(6_000);
    await tap("What's left");
    await flush(6_000);
    const next = store.getSnapshot().lost[1]!;
    expect(next.asked.title).toBe(USAGE);
    await tap("Close");
    expect(store.getSnapshot().lost).toEqual([next]);
    await flush(DECISION_CARD_IN_PLACE_MS - 1);
    await tap("Close");
    expect(store.getSnapshot().lost).toEqual([next]);
    await flush(1);
    await tap("Close");
    expect(store.getSnapshot().lost).toEqual([]);
  });

  for (const [size, stands] of [
    [1, "row"],
    [1.3, "row"],
    [1.35, null],
  ] as const)
    test(`at text size ${size} a label stands ${stands ? "beside" : "above"} what it says`, async () => {
      fontScale = size;
      await open("everything");
      fontScale = 1;
      const label = [...mounted.container.querySelectorAll("*")].find(
        (node) => node.children.length === 0 && node.textContent === "If you wait",
      )!;
      expect(label.parentElement!.getAttribute("data-direction")).toBe(stands);
    });

  for (const [size, says] of [
    [1, true],
    [1.35, false],
  ] as const)
    test(`at text size ${size} the top line ${says ? "names" : "leaves out"} the workspace`, async () => {
      fontScale = size;
      await open("questions");
      fontScale = 1;
      const chat = buttons().find((each) => nameOf(each).startsWith("Open chat"))!;
      expect(chat.textContent!.includes("\u00b7")).toBe(says);
      // A screen reader has room for it all.
      expect(nameOf(chat)).toContain("Ski club");
    });

  for (const [scenario, title, controls] of [
    [
      "everything",
      "Send this reply to Nordlys Hosting?",
      ["Send it", "Don't send", "Later", "Say what you want"],
    ],
    [
      "question",
      "Which server should the new site run on?",
      ["Send answer", "Later", "Let the agent decide"],
    ],
  ] as const)
    test(`in large text, "${title}" and its buttons leave room for the rest`, async () => {
      await open(scenario);
      const scales = (words: string) =>
        [...topCard().querySelectorAll("[data-max-scale]")]
          .filter((node) => node.textContent === words)
          .map((node) => Number(node.getAttribute("data-max-scale")));
      expect(scales(title)).toEqual([2]);
      for (const control of controls) expect(scales(control)).toContain(1.5);
    });

  for (const [size, pinned] of [
    [1, true],
    [1.64, false],
    [3.12, false],
  ] as const)
    test(`at text size ${size} the line about access stands ${pinned ? "at the buttons" : "with the text"}`, async () => {
      fontScale = size;
      await open("email-access");
      await flush(600);
      fontScale = 1;
      const line = [...topCard().querySelectorAll("span")].find((node) =>
        node.textContent!.startsWith("Google must allow Opengeni to"),
      )!;
      // Outside the card's scroller it would keep its room, however large the text.
      const inScroller = (node: Element) => topCard().contains(node.closest("[data-scroller]"));
      expect(inScroller(line)).toBe(!pinned);
      expect(inScroller(button("Send email")!)).toBe(false);
    });

  test("without room for both, the page scrolls to the card under the notice", async () => {
    await open("answered-elsewhere");
    await tap("Merge");
    await flush(6_000);
    const measured = (from: Element, height: number) =>
      actRun(() => {
        let node: Element | null = from;
        while (node && !layouts.has(node)) node = node.parentElement;
        layouts.get(node!)!({ nativeEvent: { layout: { width: 366, height } } });
      });
    const notice = () => mounted.container.querySelector(`[aria-label="${LOST}"]`)!;
    const page = () => mounted.container.querySelector("[data-page]")!;
    await measured(notice(), 230);
    await measured(page().parentElement!, 550);
    expect(page().getAttribute("data-scrolls")).toBeNull();
    // Larger text needs a taller card.
    fontScale = 1.5;
    await measured(page().parentElement!, 709);
    expect(page().getAttribute("data-scrolls")).toBe("");
    await measured(page().parentElement!, 710);
    await flush(300);
    expect(page().getAttribute("data-scrolls")).toBeNull();
    fontScale = 1;
    await settled();

    await measured(page().parentElement!, 540);
    expect(page().getAttribute("data-scrolls")).toBe("");
    // It moved, so a press meant for what stood there before doesn't answer it.
    await tapNow("What's left");
    expect(topCard().textContent).toContain(USAGE);
    await tap("What's left");
    expect(topCard().textContent).not.toContain(USAGE);
    expect(text()).toContain(LOST);

    await tap("Close");
    await flush(300);
    expect(page().getAttribute("data-scrolls")).toBeNull();
  });

  test("a press or a swipe that comes too early does nothing, and counts a moment later", async () => {
    await open();
    await tap("Merge");
    expect(topCard().textContent).toContain(USAGE);
    const pan = pans.get(topCard())!;
    const swipe = () =>
      act(async () => {
        pan.onStart({ absoluteX: 230, velocityX: 0 });
        pan.onUpdate({ absoluteX: 360, velocityX: 0 });
        pan.onEnd({ absoluteX: 360, velocityX: 0 }, true);
      });
    await flush(DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS - 100);
    await tapNow("What's left");
    await act(async () => pan.onBegin({ absoluteX: 200, velocityX: 0 }));
    // The finger came down too early, whenever it is lifted.
    await flush(1_000);
    await swipe();
    expect(topCard().textContent).toContain(USAGE);
    expect(button("What's left")!.disabled).toBe(false);
    await tapNow("What's left");
    expect(topCard().textContent).not.toContain(USAGE);
  });

  test("a card the agent has just changed takes no press meant for the one before", async () => {
    await open();
    await settled();
    fixture.change("merge", { yesLabel: "Delete it" });
    await actRun(() => void store.refresh());
    // As long as reading takes.
    await flush(300);
    await tapNow("Delete it");
    expect(store.getSnapshot().undoable).toBeNull();
    await tap("Delete it");
    expect(store.getSnapshot().undoable?.cardId).toBe("merge");
  });

  test("the list opens any card, and the agent's line opens its chat", async () => {
    await open();
    await tap("8 cards are waiting. Show all cards");
    const sheet = mounted.container.querySelector("[data-sheet]")!;
    await actRun(() =>
      buttons(sheet)
        .find((each) => each.textContent?.includes("Send this reply to Nordlys Hosting?"))!
        .click(),
    );
    expect(mounted.container.querySelector("[data-sheet]")).toBeNull();
    expect(topCard().textContent).toContain("Send this reply to Nordlys Hosting?");
    await tap("Open chat, Hosting offer");
    expect(opened).toEqual(["email"]);
  });

  test("a failed first read says so and tries again", async () => {
    await open("error");
    await tap("Try again");
    await flush(600);
    expect(text()).toContain(MERGE);
  });
});

const SERVER = "Which server should the new site run on?";
const APPROVE = "Send email";

describe("questions and approvals in the stack on a phone", () => {
  test("a question is answered on its card, and its chat gets the answer", async () => {
    await open("question");
    expect(topCard().textContent).toContain(SERVER);
    // Nothing is picked or written, so there is nothing to send.
    expect(button("Send answer")!.disabled).toBe(true);
    await tap("The small one");
    expect(button("Send answer")!.disabled).toBe(false);
    await tap("Send answer");
    expect(topCard().textContent).toContain(MERGE);
    expect(text()).toContain("You: The small one");
    expect(announced).toContain("You: The small one");
    expect(fixture.chatAnswers).toEqual([]);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([{ outcome: "answered" }]);
    expect(fixture.answers).toEqual([]);
  });

  test("where several may be picked and none has to be, none of them is an answer too", async () => {
    await open("several");
    expect(button("Send answer")).toBeUndefined();
    await tap("Search");
    expect(button("None of these")).toBeUndefined();
    expect(button("Send answer")!.disabled).toBe(false);
    await tap("Search");
    await tap("None of these");
    expect(text()).toContain("You: None of these");
    await flush(6_000);
    expect(fixture.chatAnswers).toEqual([{ outcome: "answered", answers: [] }]);
  });

  test("a choice's whole text stands on its card, not in a box that scrolls", async () => {
    await open("texts");
    const last = [...topCard().querySelectorAll<HTMLElement>("span")].find((each) =>
      each.textContent?.startsWith("Hi,\n\nThe hall is closed from 4 to 8 January while the floor"),
    );
    expect(last).toBeDefined();
    const box = [...topCard().querySelectorAll<HTMLElement>("div")].filter(
      (each) => each.style.maxHeight === "160px",
    );
    expect(box).toEqual([]);
  });

  test("Undo brings the question back as it was, and nothing is sent", async () => {
    await open("question");
    await tap("The large one");
    await tap("Send answer");
    await tap("Undo");
    await flush(600);
    expect(topCard().textContent).toContain(SERVER);
    expect(
      buttons(topCard())
        .filter((each) => each.dataset.checked === "")
        .map(nameOf),
    ).toEqual(["The large one"]);
    await flush(6_000);
    expect(fixture.chatAnswers).toEqual([]);
    // It takes an answer again.
    await tap("Send answer");
    await flush(6_000);
    expect(fixture.chatAnswers).toHaveLength(1);
  });

  test("the agent may decide a question, from under its own buttons", async () => {
    await open("question");
    await tap("Let the agent decide");
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([{ outcome: "skipped", agentDecides: true }]);
  });

  test("an approval is given with its button only, never with a swipe", async () => {
    await openApproval();
    expect(await drag(260, { vx: 2 })).toBe(false);
    expect(await drag(-260, { vx: -2 })).toBe(false);
    expect(store.getSnapshot().undoable).toBeNull();
    expect(text()).not.toContain("Swipe");

    await tap(APPROVE);
    expect(topCard().textContent).toContain(MERGE);
    expect(text()).toContain(`You: ${APPROVE}`);
    expect(fixture.chatAnswers).toEqual([]);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([{ decision: "approve" }]);
  });

  test("allowing without being asked again gives the chat access with the approval, and Undo leaves neither", async () => {
    const DONT_ASK_AGAIN = "Allow, and don't ask again in this chat";
    await open("changes");
    await flush(600);
    const first = store.getSnapshot().current!.id;
    expect(await drag(260, { vx: 2 })).toBe(false);
    expect(store.getSnapshot().undoable).toBeNull();

    await tap(DONT_ASK_AGAIN);
    expect(store.getSnapshot().current!.id).not.toBe(first);
    expect(text()).toContain(`You: ${DONT_ASK_AGAIN}`);
    // The same chat's next card doesn't ask what was just answered.
    await flush(600);
    expect(button("Allow")).toBeDefined();
    expect(button(DONT_ASK_AGAIN)).toBeUndefined();
    await tap("Undo");
    await flush(6_000);
    expect(store.getSnapshot().current!.id).toBe(first);
    expect([fixture.accessGiven(), fixture.chatAnswers]).toEqual([false, []]);

    await tap(DONT_ASK_AGAIN);
    await flush(6_000);
    expect(fixture.accessGiven()).toBe(true);
    expect(fixture.chatAnswers).toMatchObject([{ decision: "approve" }]);
  });

  for (const [size, scrolled] of [
    [1, false],
    [1.5, true],
  ] as const)
    test(`at text size ${size} the second way to allow ${scrolled ? "scrolls with the text" : "stands at the buttons"}`, async () => {
      fontScale = size;
      await open("changes");
      await flush(600);
      fontScale = 1;
      const choice = button("Allow, and don't ask again in this chat")!;
      expect(topCard().querySelector("[data-scroller]")!.contains(choice)).toBe(scrolled);
    });

  test("a Skill change shows what it changes, and one press saves it", async () => {
    await open("skill");
    expect(topCard().textContent).toContain("Save the changes to “write-to-members”?");
    // Not before its files have been read.
    expect(button("Save")!.disabled).toBe(true);
    await flush(600);
    expect(topCard().textContent).toContain("Keep it under 120 words. Many read it on a phone.");
    expect(button("Save")!.disabled).toBe(false);
    await tap("Save");
    expect(topCard().textContent).toContain(MERGE);
    expect(text()).toContain("You: Save");
    await flush(6_000);
    expect(fixture.skillDecisions).toMatchObject([{ save: true, revisionId: "skill-next" }]);
    expect(fixture.chatAnswers).toEqual([]);
  });

  test("a Skill that is turned off meanwhile is read again before it can be saved", async () => {
    await open("skill");
    await flush(600);
    expect(button("Save")!.disabled).toBe(false);
    const shown = store.getSnapshot().current!;
    const { request } = shown;
    fixture.change(shown.id, {
      revision: shown.revision,
      request: { ...request!, skill: { ...request!.skill!, expectedRevisionId: null } },
    });
    await actRun(() => void store.refresh());
    // The server's answer is in, the files as they are now are not.
    await flush(300);
    expect(button("Save")?.disabled ?? true).toBe(true);
    await flush(600);
    expect(button("Save")!.disabled).toBe(false);
    await tap("Save");
    await flush(6_000);
    expect(fixture.skillDecisions).toMatchObject([{ save: true, expectedRevisionId: null }]);
  });

  test("a Skill change is declined with its button, and never saved with a swipe", async () => {
    await open("skill-removal");
    await flush(600);
    await drag(200);
    await flush(6_000);
    expect(fixture.skillDecisions).toEqual([]);
    expect(button("Permanently delete")).toBeDefined();
    await tap("Keep Skill");
    await flush(6_000);
    expect(fixture.skillDecisions).toMatchObject([{ save: false }]);
  });

  test("a double press sends one of two emails", async () => {
    await open("approvals");
    await flush(600);
    await tap(APPROVE);
    const waiting = () => store.getSnapshot().waiting.map((each) => each.title);
    const left = waiting();
    expect(left).toHaveLength(2);
    await flush(100);
    await tapNow(APPROVE);
    await flush(300);
    await tapNow(APPROVE);
    expect(waiting()).toEqual(left);
    expect(button(APPROVE)!.disabled).toBe(false);
    await flush(6_000);
    expect(fixture.chatAnswers).toHaveLength(1);
    await tap(APPROVE);
    await flush(6_000);
    expect(fixture.chatAnswers).toHaveLength(2);
  });

  test("an approval shows all of the text it sends", async () => {
    await openApproval();
    expect(topCard().textContent).toContain("Best,\nIngrid");
    expect(button("Show all")).toBeUndefined();
  });

  test("words begun on an approval stand where its buttons were, until sent or thrown away", async () => {
    await openApproval();
    await tap("Say what to change");
    await actRun(() => typed!("Ask for three months."));
    expect(button(APPROVE)).toBeUndefined();
    expect(button("Later")).toBeUndefined();
    // Another card and back, or a restart of the screen, doesn't hide them.
    await actRun(() => store.show("merge"));
    await actRun(() => store.show(fixtureId("approval")));
    expect(button(APPROVE)).toBeUndefined();
    expect(text()).toContain("Ask for three months.");

    await tap("Discard");
    expect(button(APPROVE)).toBeDefined();
    await tap("Say what to change");
    await actRun(() => typed!("Ask for three months."));
    await tap("Send");
    expect(text()).toContain("You: Declined. Ask for three months.");
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([
      { decision: "reject", message: "Ask for three months." },
    ]);
  });

  const MINE = "Hi Ida,\n\nThree months, please. {{secret:Example/token}}\n\nIngrid ";
  /** The email's own text changed in the card, and Send pressed. */
  const sendChanged = async (scenario: DecisionCardsFixtureScenario) => {
    await open(scenario);
    await flush(600);
    await tap("Edit");
    await actRun(() => typed!(MINE));
    await tap(APPROVE);
  };

  test("an email changed on its card goes out as the person wrote it, after the time to undo", async () => {
    await sendChanged("approval");
    expect(fixture.chatAnswers).toEqual([]);
    await tap("Undo");
    await flush(600);
    // It waits again with their version, which nobody has sent.
    expect(topCard().textContent).toContain("You changed this email");
    expect(topCard().textContent).toContain("Three months, please.");
    await tap(APPROVE);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([
      {
        decision: "approve",
        edits: { actionDigest: "digest", fields: { body: [{ text: MINE }] } },
      },
    ]);
    expect(text()).not.toContain("wasn't sent");
  });

  test("another card, a read and Later leave what the person is changing alone", async () => {
    await openApproval();
    await tap("Edit");
    await actRun(() => typed!(MINE));
    void store.refresh();
    await flush(300);
    await actRun(() => store.show("merge"));
    await flush(600);
    await actRun(() => store.show(fixtureId("approval")));
    await flush(600);
    expect(topCard().textContent).toContain("You changed this email");
    expect(topCard().textContent).toContain("Three months, please.");
  });

  test("approved elsewhere first: the person hears once that their version wasn't sent", async () => {
    await sendChanged("email-elsewhere");
    await flush(7_000);
    expect(text()).toContain("Your version of this email wasn't sent");
    expect(text()).toContain("The agent's version was approved first.");
    expect(text()).not.toContain("Your answer wasn't used");
    expect(announced.filter((each) => each.includes("wasn't sent"))).toHaveLength(1);
    await flush(DECISION_CARD_IN_PLACE_MS);
    await tapNow("Close");
    await flush(600);
    expect(button("Close")).toBeUndefined();
  });

  test("a teammate's own version was approved first: the agent's doesn't count as sent", async () => {
    await open("email-edited-elsewhere");
    await flush(600);
    await tap(APPROVE);
    await flush(7_000);
    expect(text()).toContain("Your answer wasn't used");
    expect(text()).toContain("Another version of it was approved first.");
    expect(fixture.chatAnswers).toEqual([]);
  });

  test("a teammate's own version was approved first: the person's doesn't count either", async () => {
    await sendChanged("email-edited-elsewhere");
    await flush(7_000);
    expect(text()).toContain("Your version of this email wasn't sent");
    expect(text()).toContain("Another version was approved first.");
    expect(text()).not.toContain("Your answer wasn't used");
  });

  test("the agent changed the email first: it waits again and offers the person's version", async () => {
    await sendChanged("email-changed");
    await flush(7_000);
    expect(text()).toContain("Your answer wasn't used");
    expect(text()).toContain("Three months, please.");
    expect(fixture.chatAnswers).toEqual([]);
    await actRun(() => store.show(fixtureId("approval")));
    await flush(600);
    expect(topCard().textContent).toContain("You changed an earlier version of this email");
    await tap("Use my changes");
    await tap(APPROVE);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([
      { edits: { actionDigest: "digest-2", fields: { body: [{ text: MINE }] } } },
    ]);
  });

  const NEEDS_GMAIL = {
    connectionId: "connection-1",
    providerDomain: "gmail.googleapis.com",
    scopes: ["https://www.googleapis.com/auth/gmail.compose"],
    consent: "Google" as const,
    product: "Gmail",
    capability: "",
  };
  const MY_VERSION = [{ decision: "approve", edits: { fields: { body: [{ text: MINE }] } } }];

  test("access allowed in the chat isn't asked for again, and the person's version is what goes out", async () => {
    let connected = false;
    await openApproval((client) => {
      const read = client.getToolActionReview.bind(client);
      client.getToolActionReview = async (...args) => ({
        ...(await read(...args)),
        ...(connected ? {} : { accessNeeded: NEEDS_GMAIL }),
      });
    });
    // Said before the press, since it opens the chat instead of sending.
    expect(topCard().textContent).toContain(
      "Google must allow Opengeni to write and send email from your Gmail first. “Send email” opens the chat, where you allow it.",
    );
    await tap("Edit");
    await actRun(() => typed!(MINE));
    await tap(APPROVE);
    await flush(600);
    expect(opened).toEqual([fixtureId("approval")]);
    expect(fixture.chatAnswers).toEqual([]);
    // Back from the chat: the stack stood behind it all along.
    connected = true;
    await tap(APPROVE);
    await flush(6_000);
    expect(opened).toHaveLength(1);
    expect(fixture.chatAnswers).toMatchObject(MY_VERSION);
  });

  test("a version that couldn't be sent goes out as it was written when it is sent again", async () => {
    await openApproval();
    await tap("Edit");
    await actRun(() => typed!(MINE));
    await tap(APPROVE);
    fixture.setOnline(false);
    await flush(7_000);
    expect(fixture.chatAnswers).toEqual([]);
    fixture.setOnline(true);
    await actRun(() => store.show(fixtureId("approval")));
    await flush(600);
    // The review couldn't be read either while the phone was offline.
    await tap("Try again");
    await flush(600);
    expect(topCard().textContent).toContain("Three months, please.");
    await tap(APPROVE);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject(MY_VERSION);
  });

  test("approving while the review can't be read never sends the agent's version instead", async () => {
    await openApproval();
    await tap("Edit");
    await actRun(() => typed!(MINE));
    await tap(APPROVE);
    fixture.setOnline(false);
    await flush(7_000);
    fixture.setOnline(true);
    await actRun(() => store.show(fixtureId("approval")));
    await flush(600);
    expect(topCard().textContent).toContain("Couldn't load the summary");
    await tap("Approve");
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject(MY_VERSION);
  });

  test("on Android, Back never throws words on an approval away", async () => {
    platform = "android";
    await openApproval();
    await tap("Say what to change");
    await actRun(() => typed!("Ask for three months."));
    expect(await pressBack()).toBe(true);
    expect(button(APPROVE)).toBeUndefined();
    expect(text()).toContain("Ask for three months.");
  });

  test("while an answer is typed, only the question's own button stays above the keyboard", async () => {
    await open("question");
    expect(button("Later")).toBeDefined();
    await setKeyboard({ screenY: 500, height: 344 });
    expect(button("Later")).toBeUndefined();
    expect(button("Send answer")).toBeDefined();
    await setKeyboard(undefined);
    expect(button("Later")).toBeDefined();
  });

  test("what is done in a chat offers its chat", async () => {
    await open("access");
    await tap("Open chat");
    expect(opened).toHaveLength(1);
  });

  test("one workspace alone, and back to all of them", async () => {
    await open("everything");
    const all = store.getSnapshot().waiting.length;
    await tap("Workspace: All workspaces");
    const { id, name } = DECISION_CARDS_FIXTURE_WORKSPACES[1];
    const mine = store.getSnapshot().waiting.filter((card) => card.workspaceId === id).length;
    await tap(`${name}, ${mine}`);
    expect(store.getSnapshot()).toMatchObject({ only: id, elsewhere: all - mine });
    expect(button(`Workspace: ${name}`)).toBeDefined();
    await tap(`${mine} cards are waiting. Show all cards`);
    await tap(`${all - mine} more in your other workspaces. Show all`);
    expect(store.getSnapshot()).toMatchObject({ only: null, elsewhere: 0 });
  });

  test("what was answered before the app opened is under Earlier", async () => {
    await open("everything");
    await tap(`${store.getSnapshot().waiting.length} cards are waiting. Show all cards`);
    expect(text()).toContain("Which room should I book for the birthday?");
    expect(text()).toContain("You: The garden room, 24 people, with a table for the cake");
  });

  test("something pressing is told about without taking the screen", async () => {
    await open("everything");
    const before = store.getSnapshot().current!.id;
    fixture.postOnTop();
    await actRun(() => void store.refresh());
    await flush(600);
    const title = "Give the customer who waited two days their money back?";
    expect(store.getSnapshot().current!.id).toBe(before);
    expect(announced.at(-1)).toBe(`New, now: ${title}`);
    // Beside the controls, never over them.
    expect(button("Workspace: All workspaces")).toBeDefined();
    await flush(DECISION_CARD_IN_PLACE_MS);
    await tap(`New, now: ${title}. Open`);
    expect(store.getSnapshot().current!.title).toBe(title);
    expect(button(`New, now: ${title}. Open`)).toBeUndefined();
  });

  test("the person's own priority moves a card, and it stays on screen", async () => {
    await open();
    const { current } = store.getSnapshot();
    await tap("Priority: No hurry");
    await tap("Now, 5");
    expect(store.getSnapshot().current!.id).toBe(current!.id);
    expect(button("Priority: Now")).toBeDefined();
  });

  test("what an agent went on without can still be changed, or left as it is", async () => {
    await open("assumed");
    const chosen = store.getSnapshot().settled.find((each) => each.state === "assumed")!;
    const changeIt = async () => {
      await tap("1 card is waiting. Show all cards");
      await tap(`Change, ${chosen.title}`);
      expect(topCard().textContent).toContain(chosen.assumed!.pick);
      expect(topCard().textContent).toContain(`Why: ${chosen.assumed!.because}`);
    };
    await changeIt();
    await tap("Leave it");
    expect(topCard().textContent).toContain(MERGE);
    expect(fixture.answers).toEqual([]);

    await changeIt();
    await tap("Session");
    await tap("Session");
    expect(topCard().textContent).toContain(MERGE);
    await flush(6_000);
    const session = chosen.choices.find((each) => each.label === "Session")!;
    expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: session.id }]);
  });

  const alsoGrows = () =>
    [...button("Also in your inbox")!.children].some((each) => each.hasAttribute("data-grows"));

  test("the list ends with the way to what isn't a card, when there is anything", async () => {
    await open();
    await tap("8 cards are waiting. Show all cards");
    expect(button("Also in your inbox")).toBeUndefined();
    await close();
    let went = 0;
    also = { label: "Also in your inbox", onPress: () => void (went += 1) };
    try {
      await open();
      await tap("8 cards are waiting. Show all cards");
      const sheet = mounted.container.querySelector("[data-sheet]")!;
      expect(sheet.textContent!.endsWith("Also in your inbox")).toBe(true);
      expect(alsoGrows()).toBe(true);
      await tap("Also in your inbox");
      expect(went).toBe(1);
      // The list doesn't stay open over the page it leads to.
      expect(mounted.container.querySelector("[data-sheet]")).toBeNull();
    } finally {
      also = null;
    }
  });

  test("the way to what isn't a card is on the page itself when no card is there", async () => {
    for (const scenario of ["empty", "error"] as const) {
      await open(scenario);
      expect(button("Also in your inbox")).toBeUndefined();
      await close();
    }
    let went = 0;
    also = { label: "Also in your inbox", onPress: () => void (went += 1) };
    try {
      await open("empty");
      expect(text()).toContain("Nothing is waiting");
      // Large text can need more than the screen has, so the page scrolls.
      const page = () => mounted.container.querySelector("[data-page]")!;
      expect(page().getAttribute("data-scrolls")).toBe("");
      // As wide as its words, or it isn't in the middle.
      expect(alsoGrows()).toBe(false);
      await tap("Also in your inbox");
      expect(went).toBe(1);
      await close();
      await open("error");
      await tap("Also in your inbox");
      expect(went).toBe(2);
      // It goes with the words it stands under.
      await tap("Try again");
      await flush(600);
      expect(text()).toContain(MERGE);
      expect(button("Also in your inbox")).toBeUndefined();
      expect(page().getAttribute("data-scrolls")).toBeNull();
      expect(scrolledTo).toBe(0);
    } finally {
      also = null;
    }
  });

  test("what an agent answered for them stands apart, and one press takes it back", async () => {
    await open("answered-for-you");
    const renew = "Renew nordfjell.com for two years instead of one?";
    await tap("8 cards are waiting. Show all cards");
    expect(text()).toContain("Answered for you");
    expect(text()).toContain("Two years. Do that with all of them");
    await tap(`Take back, ${renew}`);
    await flush(600);
    expect(mounted.container.querySelector("[data-sheet]")).toBeNull();
    expect(topCard().textContent).toContain(renew);
    expect(topCard().textContent).toContain("You took back “Two years. Do that with all of them”");
    expect(store.getSnapshot().forYou.map((each) => each.id)).toEqual(["lunch"]);
  });

  test("an agent that answered anew just before is told, and that can be taken back too", async () => {
    await open("answered-anew");
    const renew = "Renew nordfjell.com for two years instead of one?";
    await tap("8 cards are waiting. Show all cards");
    await tap(`Take back, ${renew}`);
    await flush(600);
    expect(mounted.container.querySelector("[data-sheet]")).toBeNull();
    expect(text()).toContain(`${renew}\nAnswered for you: One year`);
    expect(announced).toContain("Answered for you: One year");
    expect(button("Take back")).toBeTruthy();
    expect(text()).not.toContain("Check your connection");
  });

  test("an answer given while they read the card is told, with a way to take it back", async () => {
    await open("one");
    fixture.answerForThem("merge");
    await actRun(() => void store.refresh());
    await flush(300);
    expect(text()).toContain(`${MERGE}\nAnswered for you: Merge`);
    expect(announced).toContain("Answered for you: Merge");
    fixture.setOnline(false);
    // The second half of a double press on the line before takes nothing back.
    await tap("Take back");
    await flush(DECISION_CARD_IN_PLACE_MS);
    expect(text()).not.toContain("Couldn't take it back");
    await tap("Take back");
    await flush(600);
    expect(text()).toContain("Couldn't take it back");
    fixture.setOnline(true);
    await tap("Take back");
    await flush(600);
    expect(topCard().textContent).toContain(MERGE);
    expect(topCard().textContent).toContain("You took back “Merge");
  });
});

describe("the draft on a card, changed on a phone", () => {
  const SEND = "Send it";
  const OWN = "Hi Ida,\n\nThree months, please.\n\nIngrid";
  const changeDraft = async (scenario: DecisionCardsFixtureScenario = "draft") => {
    await open(scenario);
    await tap("Edit");
    await actRun(() => typed!(OWN));
  };

  test("it goes out as the person wrote it, after the time to undo", async () => {
    await changeDraft();
    await tap("Done");
    expect(topCard().textContent).toContain("You changed this text.");
    expect(topCard().textContent).not.toContain("from six months to three");
    await tap(SEND);
    expect(text()).toContain("You: Send it. With your changes to the text");
    await tap("Undo");
    await flush(600);
    expect(topCard().textContent).toContain("Three months, please.");
    expect(fixture.answers).toEqual([]);
    await tap(SEND);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([
      {
        answer: "yes",
        revision: 1,
        draft: {
          to: "Ida Berg, Nordlys Hosting",
          subject: "Re: Offer for next year",
          text: OWN,
        },
      },
    ]);
  });

  test("on a card with choices it goes with the choice, also one not to send", async () => {
    await changeDraft("draft-choices");
    await tap("Done");
    expect(topCard().textContent).toContain(
      "You changed this text. Your version goes with your answer.",
    );
    expect(topCard().textContent).not.toContain("when you say yes");
    await tap("Don't send it");
    // Picked, then sent with the button that names it.
    await tap("Don't send it");
    await flush(6_000);
    expect(fixture.answers).toMatchObject([
      { answer: "choice", choiceId: "no", draft: { text: OWN } },
    ]);
  });

  test("unchanged, a yes goes as before", async () => {
    await open("draft");
    await tap("Edit");
    await tap("Done");
    await tap(SEND);
    expect(text()).not.toContain("With your changes");
    await flush(6_000);
    expect(fixture.answers).toHaveLength(1);
    expect(fixture.answers[0]).not.toHaveProperty("draft");
  });

  test("Undo my changes brings the agent's text back", async () => {
    await changeDraft();
    await tap("Undo my changes");
    if (button("Done")) await tap("Done");
    expect(topCard().textContent).toContain("from six months to three");
    expect(topCard().textContent).not.toContain("You changed this text.");
  });

  test("a finger over the open text never answers the card", async () => {
    await changeDraft();
    expect(await drag(150)).toBe(false);
    await tap("Done");
    expect(await drag(150)).toBe(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes", draft: { text: OWN } }]);
  });

  test("another card and back leaves the changes alone", async () => {
    await changeDraft();
    void store.refresh();
    await flush(300);
    await actRun(() => store.show("merge"));
    await flush(600);
    await actRun(() => store.show("email"));
    await flush(600);
    expect(topCard().textContent).toContain("You changed this text.");
    expect(topCard().textContent).toContain("Three months, please.");
  });

  test("above the keyboard stands only Done, and Back on Android does the same", async () => {
    platform = "android";
    await changeDraft();
    await setKeyboard({ screenY: 500, height: 344 });
    expect(button(SEND)).toBeUndefined();
    await setKeyboard(undefined);
    expect(button(SEND)).toBeDefined();
    expect(await pressBack()).toBe(true);
    expect(button("Edit")).toBeDefined();
    expect(topCard().textContent).toContain("Three months, please.");
    expect(await pressBack()).toBe(false);
  });

  test("an empty text isn't sent, and the card says why", async () => {
    await open("draft-long");
    await tap("Edit");
    await actRun(() => typed!("  \n"));
    await tap(SEND);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    expect(topCard().textContent).toContain("Write something, or undo your changes.");
  });

  test("the field's text reported once more, as iOS does after Done, leaves the reason", async () => {
    await open("draft");
    await tap("Edit");
    await actRun(() => typed!(""));
    await tap("Done");
    await actRun(() => typed!(""));
    expect(topCard().textContent).toContain("Write something, or undo your changes.");
    await actRun(() => typed!("H"));
    expect(topCard().textContent).not.toContain("Write something, or undo your changes.");
  });

  for (const [size, stands] of [
    [1, "row"],
    [1.3, "row"],
    [1.35, null],
    [3.12, null],
  ] as const)
    test(`at text size ${size} Edit stands ${stands ? "beside" : "below"} who it goes to`, async () => {
      fontScale = size;
      await open("draft");
      fontScale = 1;
      const edit = button("Edit")!;
      expect(edit.parentElement!.getAttribute("data-direction")).toBe(stands);
      const to = [...edit.parentElement!.querySelectorAll("*")].find(
        (node) => node.children.length === 0 && node.textContent === "To",
      )!;
      expect(to.parentElement!.getAttribute("data-direction")).toBe(stands);
    });

  test("the agent replaced the card first: it waits again and offers their version", async () => {
    await changeDraft("draft-changed");
    await tap(SEND);
    await flush(7_000);
    expect(text()).toContain("Your answer wasn't used");
    expect(text()).toContain("Three months, please.");
    expect(fixture.answers).toEqual([]);
    await actRun(() => store.show("email"));
    await flush(600);
    expect(topCard().textContent).toContain("The agent changed this after you did.");
    await tap("Use my changes");
    await tap(SEND);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ revision: 2, draft: { text: OWN } }]);
  });
});

describe("a card whose middle the agent drew, on a phone", () => {
  const DEPOSIT = "How much should Berg Logistics pay up front?";
  const page = (title = DEPOSIT) => pages.get(title)!;
  const tell = (message: unknown) => actRun(() => page().tell(message));
  const share = (value: string, says: string, edited = true) => ({
    type: "opengeni.card.controls",
    problem: null as string | null,
    controls: [{ name: "deposit", kind: "value", label: "Deposit", value, says, edited }],
  });

  test("its button waits for the page, then takes what the controls say along", async () => {
    await open("drawn-deposit");
    expect(page().html).toContain('name="deposit"');
    expect(button("Use this")!.disabled).toBe(false);
    await tap("Use this");
    expect(text()).toContain(DEPOSIT);

    await tell({ type: "opengeni.card.height", height: 158 });
    await tell(share("30", "45,000 (30%)", false));
    expect(text()).toContain("Goes with “Use this”: Deposit 45,000 (30%)");
    await tell(share("40", "60,000 (40%)"));
    expect(text()).toContain("Goes with “Use this”: Deposit 60,000 (40%)");
    await tap("Use this");
    await flush(6_000);
    expect(fixture.answers).toEqual([
      expect.objectContaining({
        answer: "yes",
        fields: { deposit: "40" },
        fieldsSaid: "Deposit 60,000 (40%)",
      }),
    ]);
  });

  test.each(["a new card", "one they had begun", "one the agent changed"])(
    "choices under the page count as seen where they stand once it is drawn: %s",
    async (which) => {
      await open("choose");
      const { id, title } = store.getSnapshot().current!;
      await change(id, { html: "<p>Both, on a line of time</p>", suggestedChoiceId: "night" });
      if (which === "one they had begun") {
        // The app remembers how high each version's page was, and no test has had this one.
        await change(id, { body: "The new database is ready." });
        await change(id, { body: "The new database is ready and tested." });
        // After a restart what they set is known at once, long before the page is there.
        const saved = { fields: { deposit: "40" }, said: "Deposit 40", lines: ["Deposit 40"] };
        await actRun(() =>
          store.fill(store.getSnapshot().current!, { ...saved, problem: null, edited: true }),
        );
        expect(text()).toContain("Deposit 40");
      }
      if (which === "one the agent changed") {
        await actRun(() => page(title).tell({ type: "opengeni.card.height", height: 40 }));
        await actRun(() => page(title).tell(share("40", "60,000 (40%)")));
        await change(id, { body: "The new database is ready." });
      }
      const choices = () => topCard().querySelector('[data-role="radiogroup"]')!;
      const stand = async (y: number) => {
        const tellLayout = (node: Element, top: number, height: number) =>
          layouts.get(node)!({ nativeEvent: { layout: { width: 326, y: top, height } } });
        await actRun(() => {
          tellLayout(choices().closest("[data-scroller]")!.firstElementChild!, 0, 400);
          tellLayout(choices(), 0, 120);
          choices()
            .querySelectorAll('[data-role="radio"]')
            .forEach((row, index) => tellLayout(row, index * 56, 48));
          tellLayout(choices().parentElement!, y, 300);
        });
      };
      // Hidden just under the title for as long as the page is on its way.
      await stand(60);
      await flush(1_500);
      await actRun(() => page(title).tell({ type: "opengeni.card.height", height: 500 }));
      await actRun(() =>
        page(title).tell({ type: "opengeni.card.controls", problem: null, controls: [] }),
      );
      await stand(574);
      await flush(1_000);
      await drag(120);
      await flush(6_000);
      expect(fixture.answers).toEqual([]);
      expect(scrolledTo).toBe(18 + 574 + 120 + 12 - 400);
      await actRun(() => scrolls.get(topCard().querySelector("[data-scroller]")!)!(scrolledTo!));
      await flush(1_000);
      await drag(120);
      await flush(6_000);
      expect(fixture.answers).toMatchObject([{ answer: "choice", choiceId: "night" }]);
    },
  );

  test("where only words can answer, what the controls say goes with those", async () => {
    await open("drawn-deposit");
    await change("deposit", { wordsOnly: true, yesLabel: "Yes" });
    await tell({ type: "opengeni.card.height", height: 158 });
    await tell(share("40", "60,000 (40%)"));
    expect(button("Yes")).toBeUndefined();
    expect(text()).not.toContain("Goes with");
    await tap("Your answer");
    expect(text()).toContain("Goes with your answer: Deposit 60,000 (40%)");
  });

  test("what stood there when the finger came down is what goes along", async () => {
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)"));
    await settled();
    const finger = (type: string) =>
      actRun(() => {
        button("Use this")!.dispatchEvent(new Event(type, { bubbles: true }));
      });
    await finger("touchstart");
    await tell(share("95", "142,500 (95%)"));
    await finger("touchend");
    await tapNow("Use this");
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({
      fields: { deposit: "30" },
      fieldsSaid: "Deposit 45,000 (30%)",
    });
  });

  test("so is what stood there at a press that waits for what they have to allow", async () => {
    allowed = false;
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)"));
    await tap("Use this");
    await tell(share("95", "142,500 (95%)"));
    await flush(5_000);
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({
      fields: { deposit: "30" },
      fieldsSaid: "Deposit 45,000 (30%)",
    });
  });

  test("a press the phone called off is over, and the next one reads the card anew", async () => {
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)"));
    await settled();
    const finger = (type: string) =>
      actRun(() => {
        button("Use this")!.dispatchEvent(new Event(type, { bubbles: true }));
      });
    await finger("touchstart");
    await finger("touchcancel");
    await tell(share("60", "90,000 (60%)"));
    await flush(1_000);
    // As a screen reader presses it, without a finger.
    await tapNow("Use this");
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({ fields: { deposit: "60" } });
  });

  test("a long list says how many there are, and opens before they answer", async () => {
    await open("drawn-deposit");
    const controls = Array.from({ length: 41 }, (_, at) => ({
      name: `s${at}`,
      kind: "text",
      label: `Supplier ${at + 1}`,
      value: "x",
      says: `Offer ${at + 1}`,
    }));
    await tell({ type: "opengeni.card.controls", problem: null, controls });
    expect(button("Show all 41")).toBeUndefined();
    const heights = (shown: number, whole: number) =>
      actRun(() => {
        const words = [...topCard().querySelectorAll("*")].filter(
          (node) => layouts.has(node) && node.textContent!.startsWith("Goes with"),
        );
        const [seen, copy] = [words.at(0)!, words.at(-1)!];
        expect(copy.closest("[aria-hidden=true]")).toBeTruthy();
        layouts.get(seen)!({ nativeEvent: { layout: { width: 326, height: shown } } });
        layouts.get(copy)!({ nativeEvent: { layout: { width: 326, height: whole } } });
      });
    await heights(57, 57);
    expect(button("Show all 41")).toBeUndefined();
    await heights(57, 475);
    await tap("Show all 41");
    const lines = [...topCard().querySelectorAll("*")].filter((node) => !node.children.length);
    expect(lines.some((node) => node.textContent === "Supplier 41: Offer 41")).toBe(true);
    await tap("Show less");
    expect(button("Show all 41")).toBeDefined();
  });

  test("a control that isn't filled in holds the button and the swipe back, and says why", async () => {
    await open("drawn-deposit");
    await tell({ ...share("", ""), problem: "Deposit: Fill this in" });
    expect(text()).toContain("Deposit: Fill this in");
    expect(button("Use this")!.disabled).toBe(true);
    expect(text()).not.toContain("Swipe right for “Use this”");
    await drag(200);
    expect(text()).toContain(DEPOSIT);
    await tap("No deposit");
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({ answer: "no" });
    expect(fixture.answers[0]!.fields).toBeUndefined();
  });

  test("their own words take along what they changed, and say so before they are sent", async () => {
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)", false));
    await tap("Say what you want");
    expect(text()).not.toContain("Goes with your answer");
    await tell(share("40", "60,000 (40%)"));
    expect(text()).toContain("Goes with your answer: Deposit 60,000 (40%)");
    await actRun(() => typed!("Only if they sign this week"));
    await tap("Send");
    await flush(6_000);
    expect(fixture.answers).toEqual([
      expect.objectContaining({
        answer: "words",
        text: "Only if they sign this week",
        fields: { deposit: "40" },
        fieldsSaid: "Deposit 60,000 (40%)",
      }),
    ]);
  });

  test("while they write in the page, the buttons make room for the keyboard", async () => {
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)", false));
    await tell({ type: "opengeni.card.caret", at: [60, 80] });
    expect(button("Use this")).toBeDefined();
    await setKeyboard({ screenY: 508, height: 336 });
    expect(button("Use this")).toBeUndefined();
    await setKeyboard(undefined);
    await tell({ type: "opengeni.card.caret", at: null });
    expect(button("Use this")!.disabled).toBe(false);
  });

  test("a finger on a control moves that, and beside it the card", async () => {
    await open("drawn-deposit");
    await tell({ type: "opengeni.card.holds", held: [[0, 40, 326, 84], ["no"]] });
    const fails = (absoluteX: number, absoluteY: number) => {
      let failed = false;
      pans.get(topCard())!.onTouchesDown!(
        { allTouches: [{ absoluteX, absoluteY }] },
        { fail: () => (failed = true) },
      );
      return failed;
    };
    expect(fails(200, 260)).toBe(true);
    expect(fails(200, 300)).toBe(false);
    expect(fails(200, 210)).toBe(false);
  });

  test("an ordinary card doesn't look for controls under the finger", async () => {
    await open("one");
    expect(pans.get(topCard())!.onTouchesDown).toBeUndefined();
    expect(pages.size).toBe(0);
  });

  test("a page that breaks, or never comes, leaves the words and a button that works", async () => {
    await open("drawn-deposit");
    await tell({ type: "opengeni.preview.failed", failed: true });
    expect(topCard().textContent).toContain("I suggest 30%");
    expect(mounted.container.querySelector("[data-web-view]")).toBeNull();
    await close();

    await open("drawn-deposit");
    expect(topCard().textContent).not.toContain("I suggest 30%");
    await flush(8_000);
    expect(topCard().textContent).toContain("I suggest 30%");
    await tap("Use this");
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({ answer: "yes" });
    expect(fixture.answers[0]!.fields).toBeUndefined();
  });

  test("a page that never says what its controls are gives way to the words", async () => {
    await open("drawn-deposit");
    await tell({ type: "opengeni.card.height", height: 158 });
    await flush(1_000);
    // It has waited long enough to show that it waits.
    expect(button("Use this")!.disabled).toBe(true);
    await flush(7_000);
    expect(topCard().textContent).toContain("I suggest 30%");
    expect(button("Use this")!.disabled).toBe(false);
  });

  test("a page the phone ended comes back with what the person had set", async () => {
    await open("drawn-deposit");
    await tell(share("40", "60,000 (40%)"));
    expect(page().html).not.toContain('{"deposit":"40"}');
    await actRun(() => page().end());
    expect(page().html).toContain('{"deposit":"40"}');
    expect(topCard().textContent).not.toContain("I suggest 30%");
    expect(text()).toContain("Goes with “Use this”: Deposit 60,000 (40%)");
    // Ended before it said anything, it won't get further the next time either.
    await actRun(() => page().end());
    expect(topCard().textContent).toContain("I suggest 30%");
    await close();
    // The next time the app starts, it is tried again.
    await open("drawn-deposit");
    expect(topCard().textContent).not.toContain("I suggest 30%");
  });

  test("a slow page shows that it is on its way, also where its room is known", async () => {
    const spins = () => topCard().querySelector("[data-spinner]") !== null;
    await open("drawn-deposit");
    await flush(300);
    expect(spins()).toBe(true);
    await tell({ type: "opengeni.card.height", height: 158 });
    await tell(share("30", "45,000 (30%)", false));
    expect(spins()).toBe(false);
    await actRun(() => page().end());
    expect(spins()).toBe(false);
    await flush(300);
    expect(spins()).toBe(true);
    await tell({ type: "opengeni.card.height", height: 158 });
    expect(spins()).toBe(false);
  });

  test("a page that keeps ending gives way to the words", async () => {
    await open("drawn-deposit");
    for (let time = 0; time < 3; time++) {
      await tell(share("30", "45,000 (30%)", false));
      expect(topCard().textContent).not.toContain("I suggest 30%");
      await actRun(() => page().end());
    }
    expect(topCard().textContent).toContain("I suggest 30%");
  });

  test("a link in the page opens from a touch, never by itself", async () => {
    await open("drawn-deposit");
    await tell(share("30", "45,000 (30%)", false));
    const go = () => page().go("https://example.com/");
    expect(go()).toBe(false);
    await flush(200);
    expect(links).toEqual([]);
    const view = mounted.container.querySelector("[data-web-view]")!;
    // A quick touch is told only after the link asked.
    expect(go()).toBe(false);
    await actRun(() => void view.dispatchEvent(new Event("touchend", { bubbles: true })));
    await flush(200);
    expect(links).toEqual(["https://example.com/"]);
    await flush(2_000);
    go();
    await flush(200);
    expect(links).toHaveLength(1);
  });

  test("a screen reader opens a link in the page, which it never touches", async () => {
    screenReaderOn = true;
    try {
      await open("drawn-deposit");
      await tell(share("30", "45,000 (30%)", false));
      page().go("https://example.com/");
      await flush(200);
      expect(links).toEqual(["https://example.com/"]);
    } finally {
      screenReaderOn = false;
    }
  });

  test("an app without a web view shows the words at once", async () => {
    drawsHtml = false;
    await open("drawn-deposit");
    expect(topCard().textContent).toContain("I suggest 30%");
    expect(button("Use this")!.disabled).toBe(false);
    await tap("Use this");
    await flush(6_000);
    expect(fixture.answers[0]).toMatchObject({ answer: "yes" });
  });

  test("the next card's page is there before the card is reached", async () => {
    await open("drawn");
    expect(topCard().textContent).toContain("Invite these customers");
    expect(page().html).toContain('name="deposit"');
  });
});

describe("an answer the person has to allow something for first, on a phone", () => {
  const RENEW = "Renew nordfjell.com for two years instead of one?";
  /** Nothing has left: no answer, no time to undo, and the same card. */
  const stands = (title: string) => {
    expect(topCard().textContent).toContain(title);
    expect(store.getSnapshot().unsent.size).toBe(0);
    expect(button("Undo")).toBeUndefined();
    expect(fixture.answers).toEqual([]);
    expect(fixture.chatAnswers).toEqual([]);
  };
  beforeEach(() => {
    allowed = false;
  });

  test("a button waits for them, then answers by itself, with the time to undo", async () => {
    await open();
    await tap("Merge");
    await flush(20_000);
    stands(MERGE);
    expect(announced).toEqual([]);
    await answerAsked(true);
    expect(topCard().textContent).toContain(USAGE);
    expect(announced).toEqual(["You: Merge"]);
    expect(button("Undo")).toBeDefined();
    expect(fixture.answers).toEqual([]);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "yes" }]);
    // Allowed once is allowed: the next one goes at once.
    await tap("Later");
    await tap("Close");
    expect(await drag(-120)).toBe(true);
    expect(asked).toEqual([]);
    expect(topCard().textContent).not.toContain(USAGE);
  });

  test("a swipe puts the card back until they allow it, and a no is theirs too", async () => {
    await open();
    expect(await drag(-120)).toBe(true);
    stands(MERGE);
    await answerAsked(false);
    await flush(6_000);
    stands(MERGE);
    expect(await drag(-120)).toBe(true);
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "no" }]);
    expect(topCard().textContent).toContain(USAGE);
  });

  test("Not now keeps the words and the choice", async () => {
    await open();
    await tap("Say what you want");
    await actRun(() => typed!("Merge it, but tell support first"));
    await tap("Send");
    await answerAsked(false);
    await flush(6_000);
    stands(MERGE);
    expect(mounted.container.querySelector("textarea")!.value).toBe(
      "Merge it, but tell support first",
    );
    await tap("Send");
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([
      { answer: "words", text: "Merge it, but tell support first" },
    ]);
  });

  /** As a screen reader presses it: also where a finger reaches nothing. */
  const pressAnyway = (label: string) =>
    actRun(() => {
      const target = buttons().find((each) => nameOf(each).startsWith(label));
      if (!target) throw new Error(`No button ${label} in: ${buttons().map(nameOf)}`);
      target.click();
    });

  test("the card takes no touches while they are asked, and does again after Not now", async () => {
    await open();
    await tap("Merge");
    await tapNow("Don't merge");
    await tapNow("Later");
    expect(asked).toHaveLength(1);
    expect(button("Merge")).toBeDefined();
    await answerAsked(false);
    await tapNow("Don't merge");
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "no" }]);
  });

  test("of two presses while they are asked, only the last one counts", async () => {
    await open();
    await tap("Merge");
    await pressAnyway("Don't merge");
    expect(asked).toHaveLength(2);
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "no" }]);
  });

  test("put away while they are asked, the card stays away and nothing is answered", async () => {
    await open();
    await tap("Merge");
    await pressAnyway("Later");
    await pressAnyway("In a week");
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    expect(store.getSnapshot().away.map((each) => each.title)).toContain(MERGE);
    expect(topCard().textContent).toContain(USAGE);
  });

  test("the words that go out are those that stood there at the press", async () => {
    await open();
    await tap("Say what you want");
    await actRun(() => typed!("Merge it after lunch"));
    await tap("Send");
    await actRun(() => typed!("Merge it after lunch, but wait, not if supp"));
    expect(mounted.container.querySelector("textarea")!.value).toBe("Merge it after lunch");
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toMatchObject([{ answer: "words", text: "Merge it after lunch" }]);
  });

  test("a card the agent changed meanwhile isn't answered", async () => {
    await open();
    await tap("Merge");
    await change("merge", { title: DELETE });
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    expect(text()).toContain(LOST);
    expect(topCard().textContent).toContain(DELETE);
  });

  test("Later asks for nothing", async () => {
    await open();
    await tap("Later");
    await actRun(() =>
      buttons()
        .find((each) => each.textContent?.startsWith("In a week"))!
        .click(),
    );
    expect(asked).toEqual([]);
    expect(topCard().textContent).toContain(USAGE);
  });

  test("a question keeps what is picked, and its chat gets it once allowed", async () => {
    await open("question");
    await tap("The small one");
    await tap("Send answer");
    await answerAsked(false);
    await flush(6_000);
    stands(SERVER);
    expect(text()).not.toContain("Couldn't");
    expect(button("The small one")!.dataset.checked).toBe("");
    await tap("Send answer");
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([{ outcome: "answered" }]);
  });

  test("an email keeps the person's version, and that is what goes out once allowed", async () => {
    await openApproval();
    await tap("Edit");
    await actRun(() => typed!("Hi Ida,\n\nThree months, please."));
    await tap(APPROVE);
    await answerAsked(false);
    await flush(6_000);
    stands("Three months, please.");
    // Nothing failed, so nothing says so.
    expect(button("Try again")).toBeUndefined();
    await tap(APPROVE);
    await answerAsked(true);
    await flush(6_000);
    expect(fixture.chatAnswers).toMatchObject([
      {
        decision: "approve",
        edits: { fields: { body: [{ text: "Hi Ida,\n\nThree months, please." }] } },
      },
    ]);
  });

  test("taking an answer back from the list waits for them, with the list put away", async () => {
    await open("answered-for-you");
    const list = "8 cards are waiting. Show all cards";
    await tap(list);
    await tap(`Take back, ${RENEW}`);
    expect(mounted.container.querySelector("[data-sheet]")).toBeNull();
    // Not while the list is still on its way out.
    expect(asked).toEqual([]);
    await flush(500);
    await answerAsked(false);
    await flush(600);
    expect(store.getSnapshot().forYou).toHaveLength(2);
    expect(topCard().textContent).not.toContain(RENEW);
    await tap(list);
    await tap(`Take back, ${RENEW}`);
    await flush(500);
    await answerAsked(true);
    await flush(600);
    expect(topCard().textContent).toContain(RENEW);
    expect(store.getSnapshot().forYou.map((each) => each.id)).toEqual(["lunch"]);
  });

  test("an answer that couldn't be taken back from the list says so, and can be tried again", async () => {
    let offline = true;
    await open("answered-for-you", (client) => {
      const send = client.takeBackDecisionCardAnswer.bind(client);
      client.takeBackDecisionCardAnswer = async (...args) => {
        if (offline) throw new TypeError("Network request failed");
        return await send(...args);
      };
    });
    await tap("8 cards are waiting. Show all cards");
    await tap(`Take back, ${RENEW}`);
    await flush(500);
    await answerAsked(true);
    await flush(20_000);
    expect(text()).toContain("Couldn't take it back");
    expect(announced.filter((said) => said.includes("Couldn't take it back"))).toHaveLength(1);
    expect(store.getSnapshot().forYou).toHaveLength(2);
    offline = false;
    await tap("Take back");
    await flush(600);
    expect(text()).not.toContain("Couldn't take it back");
    expect(topCard().textContent).toContain(RENEW);
  });

  test("the line about an answer given for them can be pressed again after Not now", async () => {
    await open("one");
    fixture.answerForThem("merge");
    await actRun(() => void store.refresh());
    await flush(DECISION_CARD_IN_PLACE_MS + 300);
    await tap("Take back");
    expect(button("Take back")!.disabled).toBe(true);
    await answerAsked(false);
    expect(button("Take back")!.disabled).toBe(false);
    expect(text()).not.toContain("Couldn't take it back");
    await tap("Take back");
    await answerAsked(true);
    await flush(600);
    expect(topCard().textContent).toContain(MERGE);
  });
});

describe("over a chat", () => {
  const parents = { "chat-usage": "chat-merge", "chat-email": "chat-usage" };
  const openChat = async () => {
    closed = 0;
    await open("stack", (client) => {
      const list = client.listDecisionCards.bind(client);
      client.listDecisionCards = async (...args) => ({
        ...(await list(...args)),
        sessionParents: parents,
      });
    });
    await actRun(() => store.enterChat("chat-merge"));
    await flush(300);
  };

  test("it has that chat's cards and those below it, and closes after the last answer", async () => {
    await openChat();
    expect(store.getSnapshot().waiting.map((each) => each.id)).toEqual(["merge", "usage", "email"]);
    expect(text()).toContain("Cards in this chat");
    expect(text()).not.toContain("All workspaces");
    expect(await drag(200)).toBe(true);
    await flush(600);
    await tap("What's left");
    await flush(600);
    expect(store.getSnapshot().waiting.map((each) => each.id)).toEqual(["email"]);
    await tap("Send it");
    await flush(600);
    // The last answer can still be undone, and brings its card back.
    expect(text()).toContain("Nothing more is waiting here");
    expect(closed).toBe(0);
    await tap("Undo");
    await flush(600);
    expect(store.getSnapshot().waiting).toHaveLength(1);
    await tap("Send it");
    await flush(6_000);
    expect(closed).toBe(1);
    expect(fixture.answers).toHaveLength(3);
  });

  test("it can be closed while Undo shows, and the answer goes out once", async () => {
    await openChat();
    await tap("Merge");
    await flush(600);
    // Side by side: neither is in the other's way.
    expect(button("Undo")).toBeDefined();
    await tap("Close");
    expect(closed).toBe(1);
    expect(fixture.answers).toHaveLength(0);
    await actRun(() => store.leaveChat("chat-merge"));
    await flush(6_000);
    expect(fixture.answers).toHaveLength(1);
    expect(store.getSnapshot().waiting.some((each) => each.id === "merge")).toBe(false);
  });

  test("with another screen in front it doesn't close by itself until it is back", async () => {
    await openChat();
    expect(await drag(200)).toBe(true);
    await flush(600);
    await tap("What's left");
    await flush(600);
    await tap("Send it");
    // A page opened from a card, or a chat from a notification.
    await comesInFront(false);
    await flush(6_000);
    expect(fixture.answers).toHaveLength(3);
    expect(closed).toBe(0);
    await comesInFront(true);
    expect(closed).toBe(1);
  });

  test("its close button leaves the cards waiting", async () => {
    await openChat();
    await tap("Close");
    expect(closed).toBe(1);
    expect(store.getSnapshot().waiting).toHaveLength(3);
  });
});
