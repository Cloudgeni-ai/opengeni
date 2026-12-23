import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, useState, type ReactNode } from "react";
import {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT,
  type DecisionCardsFixture,
} from "../../react/src/testing/decision-cards-fixture";
import {
  actRun,
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";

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
};
type HostProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityElementsHidden?: boolean;
  style?: unknown;
};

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
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "aria-hidden": props.accessibilityElementsHidden ? "true" : undefined,
        "data-bottom": bottomPadding(props.style),
      },
      props.children,
    );
  };
}
const announced: string[] = [];
/** The phone under the deck; every test starts on an iPhone with the keyboard down. */
let platform: "ios" | "android" = "ios";
const WINDOW = { width: 390, height: 844 };
let keyboard: { screenY: number; height: number } | undefined;
const keyboardListeners = new Set<() => void>();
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
    for (const each of keyboardListeners) each();
  });

mock.module("react-native", () => {
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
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
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "" : undefined,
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
      isScreenReaderEnabled: async () => false,
      sendAccessibilityEvent: () => {},
    },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
    Alert: { alert: () => {} },
    Animated: {
      View: host("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    AppState: { addEventListener: () => none, currentState: "active" },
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
      addListener: (_name: string, onChange: () => void) => {
        keyboardListeners.add(onChange);
        return { remove: () => void keyboardListeners.delete(onChange) };
      },
      metrics: () => keyboard,
    },
    KeyboardAvoidingView: host("div"),
    Linking: { openURL: async () => {} },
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
    ScrollView: host("div"),
    Share: { share: async () => ({}) },
    StatusBar: { currentHeight: 24 },
    TurboModuleRegistry: { get: () => ({ getConstants: () => ({ isEdgeToEdge: true }) }) },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
    Text: host("span"),
    TextInput,
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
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
mock.module("../src/timeline/image-viewer", () => ({ NativeImageViewer: () => null }));

registerDom({ clock: "virtual" });

const { OpenGeniReactNativeProvider } = await import("../src/environment");
const { NativeDecisionDeck, useNativeDecisionStackStore } =
  await import("../src/decision-cards/index");

function adapters(storage: Map<string, string>): OpenGeniReactNativeAdapters {
  return {
    lifecycle: { currentState: () => "active", subscribe: () => () => undefined },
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
let storage: Map<string, string>;
const opened: string[] = [];

function Deck() {
  const store = useNativeDecisionStackStore({ client: fixture.client, subjectId: "person" });
  if (!store) return null;
  return createElement(NativeDecisionDeck, {
    store,
    client: fixture.client,
    subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
    markdownFor: () => (text: string) => text,
    onOpenChat: (card: { id: string }) => void opened.push(card.id),
    useVoice: () => ({ ...SILENT, ...voice }),
    focused,
  } as never);
}
async function open(scenario?: Parameters<typeof createDecisionCardsFixture>[0]["scenario"]) {
  fixture = createDecisionCardsFixture({ scenario, pictures: { "usage-a": "a", "usage-b": "b" } });
  const environment = adapters(storage);
  mounted = await renderComponent(
    <OpenGeniReactNativeProvider adapters={environment}>
      <Deck />
    </OpenGeniReactNativeProvider>,
  );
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
const buttons = (within: ParentNode = mounted.container) =>
  [...within.querySelectorAll("button")].filter(visible);
/** Its name as a screen reader says it; numbers keep their word on one line. */
const nameOf = (each: Element) =>
  (each.getAttribute("aria-label") ?? each.textContent ?? "").replaceAll("\u00a0", " ").trim();
const button = (label: string) => buttons().find((each) => nameOf(each) === label);
const tap = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`No button ${label} in: ${buttons().map(nameOf)}`);
  await actRun(() => target.click());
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
  storage = new Map();
  platform = "ios";
  keyboard = undefined;
  voice = {};
  focused = true;
  opened.length = 0;
  announced.length = 0;
});
afterEach(async () => {
  await close();
});

const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";
const USAGE = "Which Usage page should the phone get?";

describe("the stack of decision cards on a phone", () => {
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
    expect(button("What's left, Suggested, One number")!.dataset.checked).toBe("");
    expect(text()).toContain("Suggested · One number");
    expect(button("Day by day, A chart")!.dataset.checked).toBeUndefined();
  });

  test("without a suggestion nothing is picked, and the button waits for a choice", async () => {
    await open("choose");
    const night = "Tonight at 03:00";
    expect(text()).not.toContain("Suggested");
    expect(buttons().filter((each) => each.dataset.checked === "")).toEqual([]);
    expect(button("Pick one first")!.disabled).toBe(true);
    expect(text()).not.toContain("Swipe right");
    // Dragged right, it comes back instead of leaving.
    await drag(120);
    await flush(6_000);
    expect(fixture.answers).toEqual([]);
    await tap(`${night}, About 30 people online`);
    expect(button(`Pick ${night}`)!.disabled).toBe(false);
  });

  test("the picked choice is what the button, the swipe and the answer say", async () => {
    await open();
    await tap("Merge");
    await tap("Day by day, A chart");
    expect(button("Day by day, A chart")!.dataset.checked).toBe("");
    await tap("Pick Day by day");
    await flush(6_000);
    expect(fixture.answers.at(-1)).toMatchObject({ answer: "choice", choiceId: "b" });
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

  test("someone else's answer is shown, not overwritten", async () => {
    await open("answered-elsewhere");
    await tap("Merge");
    await flush(6_000);
    expect(text()).toContain("Jonas Lie");
    expect(text()).toContain("Not before Monday");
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
