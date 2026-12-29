import { expect, mock, test } from "bun:test";
import { act, createElement, useEffect, type ReactNode } from "react";
import { LEVEL_MODELS, LEVELS } from "../../react/test/fixtures/level-models";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Layout that follows the system text size: the level control's marks and
 * first frame, the work row header at the largest sizes, and the key that
 * remounts a label when the text size crosses into accessibility sizes.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins that record their resolved style, line limit and mounts. Animated
 * values resolve to their current value when a host renders; springs are
 * recorded, not run, so a value that only a spring would set stays put.
 */
let fontScale = 1;
let textMounts = 0;
let springs: number[] = [];
const layouts = new Map<string, (event: { nativeEvent: { layout: { width: number } } }) => void>();
type RootProps = {
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  accessibilityRole?: string;
  accessibilityValue?: { text?: string };
};
let levelRoot: RootProps | null = null;

class AnimatedValue {
  value: number;
  constructor(value = 0) {
    this.value = value;
  }
  setValue(value: number) {
    this.value = value;
  }
  stopAnimation() {}
  interpolate(config: { outputRange: Array<number | string> }) {
    return { interpolated: config.outputRange };
  }
}
function resolve(value: unknown): unknown {
  if (value instanceof AnimatedValue) return value.value;
  if (value && typeof value === "object" && "interpolated" in value) {
    return (value as { interpolated: unknown[] }).interpolated[0];
  }
  return value;
}
function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  if (!style || typeof style !== "object") return {};
  return Object.fromEntries(
    Object.entries(style as Record<string, unknown>)
      .filter(([key]) => key !== "transform")
      .map(([key, value]) => [key, resolve(value)]),
  );
}
type ViewLayout = (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
const viewLayouts = new Map<string, ViewLayout>();
function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    testID?: string;
    style?: unknown;
    onLayout?: ViewLayout;
  }) {
    if (props.testID === "model-level-control") levelRoot = props as RootProps;
    if (props.testID && props.onLayout) viewLayouts.set(props.testID, props.onLayout);
    return createElement(
      tag,
      { "data-testid": props.testID, "data-style": JSON.stringify(flatten(props.style)) },
      props.children,
    );
  };
}
type TextLayout = (event: { nativeEvent: { lines: { text: string }[] } }) => void;
const textLayouts = new Map<string, TextLayout>();
function TextHost(props: {
  children?: ReactNode;
  testID?: string;
  numberOfLines?: number;
  maxFontSizeMultiplier?: number;
  style?: unknown;
  onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  onTextLayout?: TextLayout;
}) {
  useEffect(() => {
    textMounts += 1;
  }, []);
  if (props.onLayout) layouts.set(String(props.children), props.onLayout);
  if (props.onTextLayout) textLayouts.set(String(props.children), props.onTextLayout);
  return createElement(
    "span",
    {
      "data-testid": props.testID,
      "data-max-scale":
        props.maxFontSizeMultiplier === undefined ? undefined : String(props.maxFontSizeMultiplier),
      "data-lines": props.numberOfLines === undefined ? "none" : String(props.numberOfLines),
      "data-style": JSON.stringify(flatten(props.style)),
    },
    props.children,
  );
}

mock.module("react-native", () => ({
  View: host("div"),
  Text: TextHost,
  ScrollView: host("div"),
  ActivityIndicator: () => null,
  Pressable: (props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) =>
    createElement(
      "button",
      { type: "button", onClick: () => props.onPress?.() },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    ),
  Animated: {
    View: host("div"),
    Text: TextHost,
    Value: AnimatedValue,
    spring: (_value: AnimatedValue, config: { toValue: number }) => ({
      start: () => springs.push(config.toValue),
    }),
    timing: () => ({ start: () => {} }),
  },
  Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  AccessibilityInfo: {
    isReduceMotionEnabled: async () => false,
    addEventListener: () => ({ remove: () => {} }),
  },
  AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
  useWindowDimensions: () => ({ width: 375, height: 667, fontScale }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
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
  default: { View: host("div"), Text: TextHost, ScrollView: host("div") },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
  FadeIn: layoutAnimation,
  FadeInDown: layoutAnimation,
  FadeOut: layoutAnimation,
  FadeOutDown: layoutAnimation,
  FadeOutUp: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { ModelLevelControl } = await import("../src/timeline/model-level-control");
const { TurnSummary, StickyWorkHeaderProvider } = await import("../src/timeline/turn");
const { LabelText } = await import("../src/timeline/label-text");
const { WholeWordText, lineBreaksInsideWord } = await import("../src/timeline/whole-word-text");
const { textLayoutMode } = await import("../src/timeline/theme");
const { OpenGeniMessagesProvider } = await import("@opengeni/react/messages");
const { ActivityDisclosure } = await import("../src/timeline/primitives");
const { ActivityRow } = await import("../src/timeline/activity");
const { QuestionMarkdownContext, QuestionText } =
  await import("../src/timeline/decisions/messages");
const { MessageFooter } = await import("../src/timeline/message-footer");
const { CollapsibleUserText, USER_MESSAGE_COLLAPSED_PX } =
  await import("../src/timeline/collapsible-user-text");

const AX5 = 3.1;

function styleOf(root: HTMLElement, testID: string): Record<string, unknown> {
  const node = root.querySelector(`[data-testid="${testID}"]`);
  if (!node) throw new Error(`no ${testID}`);
  return JSON.parse(node.getAttribute("data-style") ?? "{}") as Record<string, unknown>;
}

function levelControl(model: string) {
  return createElement(ModelLevelControl, {
    levels: LEVELS,
    models: LEVEL_MODELS,
    model,
    effort: "high",
    latencyMode: "standard",
    onModelChange: () => {},
    onEffortChange: () => {},
    onLatencyModeChange: () => {},
  });
}

test("a question's heading with Markdown stops growing where a plain one does", async () => {
  const sizeAt = async (scale: number, maxFontSizeMultiplier?: number) => {
    fontScale = scale;
    let given: { fontSize?: number; lineHeight?: number } | undefined;
    const view = await renderComponent(
      createElement(
        QuestionMarkdownContext.Provider,
        {
          value: (text, { textStyle }) => {
            given = textStyle as typeof given;
            return text;
          },
        },
        createElement(QuestionText, {
          text: "Delete `old-branch`?",
          tone: "body",
          style: { fontSize: 20, lineHeight: 26 },
          ...(maxFontSizeMultiplier ? { maxFontSizeMultiplier } : {}),
        }),
      ),
    );
    await view.unmount();
    fontScale = 1;
    return [given!.fontSize! * scale, given!.lineHeight! * scale];
  };
  expect(await sizeAt(1, 2)).toEqual([20, 26]);
  expect(await sizeAt(1.5, 2)).toEqual([30, 39]);
  expect(await sizeAt(4, 2)).toEqual([40, 52]);
  // Anything but a heading follows the phone's size all the way.
  expect(await sizeAt(4)).toEqual([80, 104]);
});

test("the level marks grow with the text size", async () => {
  for (const scale of [1, AX5]) {
    fontScale = scale;
    const view = await renderComponent(levelControl("codex/everyday"));
    try {
      const active = styleOf(view.container, "model-level-mark-0");
      const other = styleOf(view.container, "model-level-mark-1");
      expect(active.height).toBe(Math.round(4 * scale));
      expect(active.width).toBe(Math.round(11 * scale));
      expect(other.width).toBe(Math.round(4 * scale));
    } finally {
      await view.unmount();
      fontScale = 1;
    }
  }
});

test("the level name is there on the first frame and never grows in after measuring", async () => {
  springs = [];
  layouts.clear();
  const view = await renderComponent(levelControl("codex/everyday"));
  try {
    // Before measuring: the current name holds the reel's place at its own width.
    const placeholder = view.container.querySelector('[data-testid="model-level-placeholder"]');
    expect(placeholder?.textContent).toBe("Standard");
    expect(styleOf(view.container, "model-level-reel").width).toBeUndefined();
    await act(async () => {
      layouts.get("Standard")!({ nativeEvent: { layout: { width: 72 } } });
      layouts.get("Thorough")!({ nativeEvent: { layout: { width: 84 } } });
    });
    // Measured: the reel is at the current name's width at once, with no spring.
    expect(styleOf(view.container, "model-level-reel").width).toBe(72);
    expect(view.container.querySelector('[data-testid="model-level-placeholder"]')).toBeNull();
    expect(springs).toEqual([]);
    // Choosing the other level slides to it.
    await view.rerender(levelControl("codex/deep"));
    expect(springs).toEqual([-72, 84]);
  } finally {
    await view.unmount();
  }
});

test("the hold hint floats above the strip instead of widening the toolbar", async () => {
  levelRoot = null;
  const view = await renderComponent(levelControl("codex/everyday"));
  try {
    // Stepping onto the level that allows Ultrafast shows the how-to once.
    await act(async () =>
      levelRoot!.onAccessibilityAction!({ nativeEvent: { actionName: "increment" } }),
    );
    const note = styleOf(view.container, "model-level-note");
    expect(note.position).toBe("absolute");
    expect(note.bottom).toBe("100%");
    expect(view.container.textContent).toContain("Hold for Ultrafast");
  } finally {
    await view.unmount();
  }
});

function workRow(
  registered: Array<string | null>,
  { failureText = "1 step failed", open = true }: { failureText?: string; open?: boolean } = {},
) {
  return createElement(
    OpenGeniMessagesProvider,
    { messages: { "timeline.turnSummaryModel.seconds": "{count} s" } },
    createElement(
      StickyWorkHeaderProvider,
      {
        value: {
          register: (key: string, entry: unknown) => registered.push(entry ? key : null),
          reveal: () => {},
        },
      },
      <TurnSummary
        items={[]}
        status={{ kind: "worked", durationMs: 40_000 }}
        outcome="failed"
        failureText={failureText}
        foldKey="work-1"
        defaultOpen={open}
      >
        <p>Steps</p>
      </TurnSummary>,
    ),
  );
}

test("at the largest text sizes the work header wraps whole and scrolls away", async () => {
  fontScale = AX5;
  const registered: Array<string | null> = [];
  const view = await renderComponent(workRow(registered));
  await flush(10);
  try {
    const words = view.container.querySelector('[data-testid="turn-summary-words"]');
    // One line of words that wraps, to at most three lines when the turn
    // failed: the duration keeps its unit, and the failure is in the words.
    expect(words?.getAttribute("data-lines")).toBe("3");
    expect(words?.textContent).toContain("40\u00a0s");
    expect(words?.textContent).toContain("1 step failed");
    // Never pinned: no header is registered for the pinned copy.
    expect(registered.filter((key) => key !== null)).toEqual([]);
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the default size the work header keeps one line and stays pinned", async () => {
  const registered: Array<string | null> = [];
  const view = await renderComponent(workRow(registered));
  await flush(10);
  try {
    expect(view.container.querySelector('[data-testid="turn-summary-words"]')).toBeNull();
    const failure = [...view.container.querySelectorAll("span[data-lines]")].find((span) =>
      span.textContent?.includes("1 step failed"),
    );
    expect(failure?.getAttribute("data-lines")).toBe("1");
    expect(registered).toContain("work-1");
  } finally {
    await view.unmount();
  }
});

const LONG_FAILURE =
  "The model provider refused the request because the account has run out of credit for this month";

test("on a small phone at the largest text size a failed row is three lines, and opening it shows the whole reason", async () => {
  fontScale = AX5;
  const closed = await renderComponent(workRow([], { failureText: LONG_FAILURE, open: false }));
  await flush(10);
  try {
    // Collapsed, the header stops at three lines (it took about seven) and
    // nothing else of the reason shows.
    const words = closed.container.querySelector('[data-testid="turn-summary-words"]');
    expect(words?.getAttribute("data-lines")).toBe("3");
    expect(closed.container.querySelector('[data-testid="turn-failure-text"]')).toBeNull();
  } finally {
    await closed.unmount();
  }
  const opened = await renderComponent(workRow([], { failureText: LONG_FAILURE }));
  await flush(10);
  try {
    const whole = opened.container.querySelector('[data-testid="turn-failure-text"]');
    expect(whole?.textContent).toBe(LONG_FAILURE);
    expect(whole?.getAttribute("data-lines")).toBe("none");
  } finally {
    await opened.unmount();
    fontScale = 1;
  }
});

test("at the default size a failed row keeps its one-line header, and opening it shows the whole reason", async () => {
  const closed = await renderComponent(workRow([], { failureText: LONG_FAILURE, open: false }));
  await flush(10);
  try {
    const header = [...closed.container.querySelectorAll("span[data-lines]")].find((span) =>
      span.textContent?.includes(LONG_FAILURE),
    );
    expect(header?.getAttribute("data-lines")).toBe("1");
    expect(closed.container.querySelector('[data-testid="turn-failure-text"]')).toBeNull();
  } finally {
    await closed.unmount();
  }
  const opened = await renderComponent(workRow([], { failureText: LONG_FAILURE }));
  await flush(10);
  try {
    expect(opened.container.querySelector('[data-testid="turn-failure-text"]')?.textContent).toBe(
      LONG_FAILURE,
    );
    // The header itself is unchanged.
    const header = [...opened.container.querySelectorAll("span[data-lines]")].find(
      (span) =>
        span.getAttribute("data-testid") !== "turn-failure-text" &&
        span.textContent?.includes(LONG_FAILURE),
    );
    expect(header?.getAttribute("data-lines")).toBe("1");
  } finally {
    await opened.unmount();
  }
});

test("an interrupted turn says so in the host's language", async () => {
  const messages = {
    "timeline.turnSummary.interrupted": "· stopped early",
    "timeline.turnSummary.interruptedAlone": "Stopped early",
    "timeline.turnSummaryModel.seconds": "{count} s",
  };
  const alone = await renderComponent(
    createElement(
      OpenGeniMessagesProvider,
      { messages },
      <TurnSummary items={[]} outcome="cancelled">
        <p>Steps</p>
      </TurnSummary>,
    ),
  );
  const after = await renderComponent(
    createElement(
      OpenGeniMessagesProvider,
      { messages },
      <TurnSummary items={[]} outcome="cancelled" status={{ kind: "worked", durationMs: 40_000 }}>
        <p>Steps</p>
      </TurnSummary>,
    ),
  );
  await flush(10);
  try {
    // Alone, it is a word of its own, with no separator before it.
    expect(alone.container.textContent).toContain("Stopped early");
    expect(alone.container.textContent).not.toContain("·");
    expect(alone.container.textContent).not.toContain("nterrupted");
    // After the status, the separator joins them.
    expect(after.container.textContent).toMatch(/40\Ws · stopped early/);
  } finally {
    await alone.unmount();
    await after.unmount();
  }
});

test("a failed turn with nothing before its reason has no stray separator", async () => {
  for (const scale of [1, AX5]) {
    fontScale = scale;
    const alone = await renderComponent(
      <TurnSummary items={[]} outcome="failed" failureText="The model stopped" defaultOpen={false}>
        <p>Steps</p>
      </TurnSummary>,
    );
    const after = await renderComponent(
      workRow([], { failureText: "The model stopped", open: false }),
    );
    await flush(10);
    try {
      const text = alone.container.textContent ?? "";
      expect(text).toContain("The model stopped");
      expect(text).not.toContain("·");
      expect(after.container.textContent).toMatch(/40\Ws · The model stopped/);
    } finally {
      await alone.unmount();
      await after.unmount();
      fontScale = 1;
    }
  }
});

test("the layout key is stable within a text-size mode and changes across it", async () => {
  expect(textLayoutMode(1)).toBe("regular");
  expect(textLayoutMode(1.35)).toBe("regular");
  expect(textLayoutMode(1.5)).toBe("accessibility");
  expect(textLayoutMode(AX5)).toBe("accessibility");

  const label = () => createElement(LabelText, null, "Quarterly report");
  fontScale = 1;
  textMounts = 0;
  const view = await renderComponent(label());
  try {
    expect(textMounts).toBe(1);
    // A step within ordinary sizes re-lays out the same label.
    fontScale = 1.3;
    await view.rerender(label());
    expect(textMounts).toBe(1);
    // Crossing into accessibility sizes mounts it fresh, now unlimited.
    fontScale = AX5;
    await view.rerender(label());
    expect(textMounts).toBe(2);
    expect(view.container.querySelector("span")?.getAttribute("data-lines")).toBe("none");
    fontScale = 3.5;
    await view.rerender(label());
    expect(textMounts).toBe(2);
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

function rowAt(scale: number, compact = false) {
  fontScale = scale;
  return renderComponent(
    <ActivityDisclosure
      icon="search"
      title="Looked up tools for connecting an account"
      preview="capability_authorization_request"
      compact={compact}
    >
      <p>Details</p>
    </ActivityDisclosure>,
  );
}

test("a wrapped work row keeps its chevron and icon on the title's first line", async () => {
  const view = await rowAt(AX5);
  try {
    const chevron = view.container.querySelector('[data-testid="activity-row-chevron"]')!;
    const row = JSON.parse(chevron.parentElement!.getAttribute("data-style")!);
    // Top-aligned, with each glyph centred in a box one (scaled) title line tall.
    expect(row.alignItems).toBe("flex-start");
    expect(styleOf(view.container, "activity-row-chevron").height).toBe(Math.round(20 * AX5));
    expect(styleOf(view.container, "activity-row-icon").height).toBe(Math.round(20 * AX5));
    const title = [...view.container.querySelectorAll("span[data-lines]")].find(
      (span) => span.textContent === "Looked up tools for connecting an account",
    );
    expect(title?.getAttribute("data-lines")).toBe("none");
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the default size the work row stays centred on one line", async () => {
  const view = await rowAt(1);
  try {
    const chevron = view.container.querySelector('[data-testid="activity-row-chevron"]')!;
    expect(JSON.parse(chevron.parentElement!.getAttribute("data-style")!).alignItems).toBe(
      "center",
    );
    expect(styleOf(view.container, "activity-row-icon").height).toBe(20);
  } finally {
    await view.unmount();
  }
});

test("the rolling ticker keeps one line at the largest sizes instead of wrapping into its frame", async () => {
  const view = await rowAt(AX5, true);
  try {
    const title = [...view.container.querySelectorAll("span[data-lines]")].find(
      (span) => span.textContent === "Looked up tools for connecting an account",
    );
    expect(title?.getAttribute("data-lines")).toBe("1");
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

function failedRowAt(scale: number) {
  fontScale = scale;
  return renderComponent(
    <ActivityDisclosure
      icon="search"
      title="Search projects"
      chip={{ tone: "bad", text: "Failed" }}
    >
      <p>Details</p>
    </ActivityDisclosure>,
  );
}

test("at the largest sizes a failed row's chip sits under its title instead of beside it", async () => {
  const view = await failedRowAt(AX5);
  try {
    const chip = view.container.querySelector('[data-testid="activity-row-chip"]')!;
    // Inside the title column, which stacks, so the title keeps the full width.
    expect(chip.parentElement!.getAttribute("data-testid")).toBe("activity-row-title-column");
    expect(styleOf(view.container, "activity-row-title-column").flexDirection).toBe("column");
    expect(chip.textContent).toContain("Failed");
    // The status dot grows with the text instead of reading as a stray point.
    expect(styleOf(view.container, "chip-dot").width).toBe(Math.round(6 * AX5));
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the default size a failed row's chip stays in the right gutter", async () => {
  const view = await failedRowAt(1);
  try {
    const chip = view.container.querySelector('[data-testid="activity-row-chip"]')!;
    expect(chip.parentElement!.getAttribute("data-testid")).not.toBe("activity-row-title-column");
    expect(styleOf(view.container, "activity-row-title-column").flexDirection).toBe("row");
    expect(styleOf(view.container, "activity-row-chip").paddingLeft).toBe(8);
    expect(styleOf(view.container, "chip-dot").width).toBe(6);
  } finally {
    await view.unmount();
  }
});

function chipTextStyle(root: HTMLElement): Record<string, unknown> {
  const text = root.querySelector('[data-testid="activity-row-chip"] span')!;
  return JSON.parse(text.getAttribute("data-style") ?? "{}") as Record<string, unknown>;
}

test("at the largest sizes the title and chip get the whole row width under the glyphs", async () => {
  const view = await failedRowAt(AX5);
  try {
    const frame = styleOf(view.container, "activity-row-frame");
    expect(frame.flexDirection).toBe("column");
    // The chevron and icon share a line of their own...
    const lead = view.container.querySelector('[data-testid="activity-row-lead"]')!;
    expect(lead.querySelector('[data-testid="activity-row-chevron"]')).not.toBeNull();
    expect(lead.querySelector('[data-testid="activity-row-icon"]')).not.toBeNull();
    // ...and the title column is a sibling under them, not squeezed beside them.
    const column = view.container.querySelector('[data-testid="activity-row-title-column"]')!;
    expect(column.parentElement!.getAttribute("data-testid")).toBe("activity-row-frame");
    expect(lead.contains(column)).toBe(false);
    expect(styleOf(view.container, "activity-row-chip").maxWidth).toBe("100%");
    // The chip keeps the mono face of the default size, as the web chip does.
    expect(chipTextStyle(view.container).fontFamily).toBe((await failedRowFont(1)).fontFamily);
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

async function failedRowFont(scale: number) {
  const saved = fontScale;
  const view = await failedRowAt(scale);
  try {
    return chipTextStyle(view.container);
  } finally {
    await view.unmount();
    fontScale = saved;
  }
}

test("at the default size the row keeps its glyphs, title and chip on one line", async () => {
  const view = await failedRowAt(1);
  try {
    const frame = styleOf(view.container, "activity-row-frame");
    expect(frame.flexDirection).toBe("row");
    expect(frame.alignItems).toBe("center");
    expect(frame.gap).toBe(8);
    expect(frame.paddingVertical).toBe(10);
    expect(view.container.querySelector('[data-testid="activity-row-lead"]')).toBeNull();
    const chevron = view.container.querySelector('[data-testid="activity-row-chevron"]')!;
    expect(chevron.parentElement!.getAttribute("data-testid")).toBe("activity-row-frame");
  } finally {
    await view.unmount();
  }
});

test("a failed or interrupted row's fallback status comes from the localized strings", async () => {
  const messages = {
    "timeline.chip.failed": "échec",
    "timeline.chip.interrupted": "interrompu",
    "timeline.agentRow.failed": "agent en échec",
    "timeline.agentRow.interrupted": "agent interrompu",
  };
  const worker = (status: "failed" | "cancelled") => ({
    kind: "worker" as const,
    id: `w-${status}`,
    turnId: null,
    callId: null,
    action: "spawn" as const,
    prompt: null,
    title: "Research",
    workerSessionId: null,
    failure: null,
    status,
    occurredAt: "2026-11-30T10:00:00.000Z",
  });
  const view = await renderComponent(
    <OpenGeniMessagesProvider locale="fr" messages={messages}>
      <ActivityDisclosure icon="search" title="Search" failed>
        <p>Details</p>
      </ActivityDisclosure>
      <ActivityDisclosure icon="search" title="Search" cancelled>
        <p>Details</p>
      </ActivityDisclosure>
      <ActivityRow item={worker("failed")} />
      <ActivityRow item={worker("cancelled")} />
    </OpenGeniMessagesProvider>,
  );
  try {
    const text = view.container.textContent ?? "";
    expect(text).toContain("échec");
    expect(text).toContain("interrompu");
    expect(text).toContain("agent en échec");
    expect(text).toContain("agent interrompu");
    expect(text).not.toMatch(/\bfailed\b|\binterrupted\b/);
  } finally {
    await view.unmount();
  }
});

test("at the largest sizes a failed worker row puts its status under the text", async () => {
  fontScale = AX5;
  const view = await renderComponent(
    <ActivityRow
      item={{
        kind: "worker",
        id: "w1",
        turnId: null,
        callId: null,
        action: "spawn",
        prompt: null,
        title: "Research",
        workerSessionId: null,
        failure: null,
        status: "failed",
        occurredAt: "2026-11-30T10:00:00.000Z",
      }}
    />,
  );
  try {
    expect(styleOf(view.container, "activity-row-frame").flexDirection).toBe("column");
    const text = view.container.querySelector('[data-testid="worker-row-text"]')!;
    expect(text.parentElement!.getAttribute("data-testid")).toBe("activity-row-frame");
    // The chip follows the text in the column, not beside it.
    expect(text.nextElementSibling!.querySelector('[data-testid="chip-dot"]')).not.toBeNull();
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the largest sizes a model off the levels wraps between whole parts, with no stray separator", async () => {
  fontScale = AX5;
  const view = await renderComponent(levelControl("codex/small"));
  try {
    const parts = view.container.querySelector('[data-testid="model-level-custom-parts"]')!;
    expect(styleOf(view.container, "model-level-custom-parts").flexWrap).toBe("wrap");
    expect([...parts.querySelectorAll("span")].map((span) => span.textContent)).toEqual([
      "Small",
      "High",
    ]);
    expect(parts.textContent).not.toContain("·");
    // Its own line, so no fixed width cuts it.
    expect(styleOf(view.container, "model-level-control").flexShrink).toBe(1);
    // A screen reader hears the model and effort; the control stays adjustable
    // because swiping still moves it onto a level.
    expect(levelRoot?.accessibilityRole).toBe("adjustable");
    expect(levelRoot?.accessibilityValue?.text).toBe("Small, High");
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the default size a model off the levels keeps its one-line label", async () => {
  const view = await renderComponent(levelControl("codex/small"));
  try {
    expect(view.container.querySelector('[data-testid="model-level-custom-parts"]')).toBeNull();
    expect(view.container.textContent).toContain("Small · High");
    expect(styleOf(view.container, "model-level-control").flexShrink).toBe(0);
  } finally {
    await view.unmount();
  }
});

test("a message footer wraps inside its column instead of pushing the time off screen", async () => {
  for (const scale of [1, AX5]) {
    fontScale = scale;
    const view = await renderComponent(
      <MessageFooter
        text="Hi"
        occurredAt="2026-11-29T21:00:00.000Z"
        align="end"
        onCopy={() => {}}
      />,
    );
    try {
      const footer = styleOf(view.container, "message-footer-end");
      // Wrapping, bounded by its column and at least one 44 pt line tall; a
      // fixed 44 pt row that couldn't wrap overflowed past the right edge.
      expect(footer.flexWrap).toBe("wrap");
      expect(footer.maxWidth).toBe("100%");
      expect(footer.minHeight).toBe(44);
      expect(footer.height).toBeUndefined();
      expect(footer.justifyContent).toBe("flex-end");
      // One line sits centred in the 44 pt row, where the time was before it
      // could wrap; a wrapping row would otherwise stack it at the top.
      expect(footer.alignContent).toBe("center");
    } finally {
      await view.unmount();
      fontScale = 1;
    }
  }
});

test("a model off the levels, or a single level, draws no marks", async () => {
  const off = await renderComponent(levelControl("codex/small"));
  try {
    expect(off.container.querySelector('[data-testid^="model-level-mark-"]')).toBeNull();
  } finally {
    await off.unmount();
  }
  const single = await renderComponent(
    createElement(ModelLevelControl, {
      levels: [LEVELS[0]!],
      models: LEVEL_MODELS,
      model: "codex/everyday",
      effort: "high",
      latencyMode: "standard",
      onModelChange: () => {},
      onEffortChange: () => {},
      onLatencyModeChange: () => {},
    }),
  );
  try {
    expect(single.container.querySelector('[data-testid^="model-level-mark-"]')).toBeNull();
  } finally {
    await single.unmount();
  }
  // On a level among several, the marks are there.
  const on = await renderComponent(levelControl("codex/everyday"));
  try {
    expect(on.container.querySelector('[data-testid="model-level-mark-1"]')).not.toBeNull();
  } finally {
    await on.unmount();
  }
});

async function layOut(testID: string, height: number) {
  await act(async () => {
    viewLayouts.get(testID)!({ nativeEvent: { layout: { width: 240, height } } });
  });
}

test("a long sent message is clipped without squeezing its text, and re-decides on a size change", async () => {
  const view = await renderComponent(
    <CollapsibleUserText>
      <p>long message</p>
    </CollapsibleUserText>,
  );
  try {
    // At the largest size the text needs 1204 pt: collapsed behind the clip.
    await layOut("user-message-content", 1204);
    const clip = styleOf(view.container, "user-message-clip");
    expect(clip.maxHeight).toBe(USER_MESSAGE_COLLAPSED_PX);
    // A scroll container to layout, so the content keeps its own height
    // inside the clip; `hidden` measured it against the clip's max height.
    expect(clip.overflow).toBe("scroll");
    // Measured while collapsed too: back at the default size the text needs
    // 180 pt, so it shows whole and the disclosure goes.
    await layOut("user-message-content", 180);
    expect(styleOf(view.container, "user-message-clip").maxHeight).toBeUndefined();
    expect(view.container.querySelector("button")).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("a break inside a word is told apart from a break between words", () => {
  expect(lineBreaksInsideWord(["Byggem", "øte"])).toBe(true);
  expect(lineBreaksInsideWord(["Bygge", "møte i dag"])).toBe(true);
  expect(lineBreaksInsideWord(["Byggemøte ", "i dag"])).toBe(false);
  expect(lineBreaksInsideWord(["Bygge-", "møte"])).toBe(false);
  expect(lineBreaksInsideWord(["Byggemøte"])).toBe(false);
});

test("a title whose one word is wider than the line grows less with the text size instead of splitting", async () => {
  fontScale = AX5;
  const view = await renderComponent(createElement(WholeWordText, null, "Byggemøte"));
  const span = () => view.container.querySelector("span")!;
  const layout = async (lines: string[]) => {
    await act(async () =>
      textLayouts.get("Byggemøte")!({ nativeEvent: { lines: lines.map((text) => ({ text })) } }),
    );
  };
  try {
    // Full size first; nothing caps it.
    expect(span().getAttribute("data-max-scale")).toBeNull();
    // Split mid-word: one step smaller.
    await layout(["Byggem", "øte"]);
    const first = Number(span().getAttribute("data-max-scale"));
    expect(first).toBeCloseTo(AX5 * 0.85, 5);
    // Still split: another step.
    await layout(["Byggemø", "te"]);
    const second = Number(span().getAttribute("data-max-scale"));
    expect(second).toBeLessThan(first);
    // Whole: it stays there.
    await layout(["Byggemøte"]);
    expect(Number(span().getAttribute("data-max-scale"))).toBe(second);
  } finally {
    await view.unmount();
    fontScale = 1;
  }
});

test("at the default size a split word changes nothing", async () => {
  const view = await renderComponent(createElement(WholeWordText, null, "Byggemøte"));
  try {
    await act(async () =>
      textLayouts.get("Byggemøte")!({
        nativeEvent: { lines: [{ text: "Byggem" }, { text: "øte" }] },
      }),
    );
    expect(view.container.querySelector("span")!.getAttribute("data-max-scale")).toBeNull();
  } finally {
    await view.unmount();
  }
});
