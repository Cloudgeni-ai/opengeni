import { act } from "react";
import { expect, jest, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { createOpenGeniText } from "@opengeni/react/messages";
import {
  flush,
  registerDom,
  renderComponent,
  withVirtualClock,
} from "../../react/test/render-hook";
import {
  spokenLiveElapsed,
  turnHeaderAccessibilityLabel,
  untilNextSpokenElapsed,
} from "../src/timeline/turn-header-label";

/*
 * Bun cannot parse react-native's Flow sources, so the host components are
 * stood in for by DOM elements that keep the accessibility props a screen
 * reader uses; the turn row itself is the real one.
 */
type HostProps = {
  children?: ReactNode;
  testID?: string;
  accessibilityLabel?: string;
  accessibilityElementsHidden?: boolean;
  importantForAccessibility?: string;
};
function host(tag: string) {
  return function Host(props: HostProps) {
    return createElement(
      tag,
      {
        "data-testid": props.testID,
        "aria-label": props.accessibilityLabel,
        "aria-hidden":
          props.accessibilityElementsHidden && props.importantForAccessibility === "no"
            ? "true"
            : undefined,
      },
      props.children,
    );
  };
}

mock.module("react-native", () => {
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    accessibilityLabel?: string;
    accessibilityRole?: string;
    onPress?: () => void;
  }) {
    return createElement(
      "button",
      {
        type: "button",
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
        onClick: () => props.onPress?.(),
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
    Animated: {
      View: host("div"),
      Value: function AnimatedValue() {},
      timing: () => ({ start: () => {} }),
    },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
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
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { TurnSummary } = await import("../src/timeline/turn");
type Props = Parameters<typeof TurnSummary>[0];

const t = createOpenGeniText();
const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

async function header(props: Omit<Props, "items" | "children"> & { items?: Props["items"] }) {
  const view = await renderComponent(
    <TurnSummary items={[]} {...props}>
      {null}
    </TurnSummary>,
  );
  await flush(20);
  const button = () => view.container.querySelector("button[data-role='button']")!;
  return { view, button, label: () => button().getAttribute("aria-label") };
}

test("the label joins the header's words with commas and no visual separator", () => {
  expect(
    turnHeaderAccessibilityLabel({
      status: "Worked for 40s",
      facets: ["2 memories saved · 1 memory updated", " ", "·"],
      failure: "The tool · failed",
      interrupted: "Interrupted",
    }),
  ).toBe("Worked for 40s, 2 memories saved, 1 memory updated, The tool · failed, Interrupted");
  expect(turnHeaderAccessibilityLabel({ status: "Waiting", elapsed: null })).toBe("Waiting");
  expect(turnHeaderAccessibilityLabel({})).toBeUndefined();
});

test("the spoken live time moves on in whole minutes", () => {
  expect(spokenLiveElapsed(t, 0)).toBeNull();
  expect(spokenLiveElapsed(t, 59_999)).toBeNull();
  expect(spokenLiveElapsed(t, 158_000)).toBe(t("timeline.turnSummaryModel.minutes", { count: 2 }));
  expect(spokenLiveElapsed(t, 3_725_000)).toBe(
    t("timeline.turnSummaryModel.hoursMinutes", { hours: 1, minutes: "02" }),
  );
  expect(spokenLiveElapsed(t, Number.NaN)).toBeNull();
  expect(untilNextSpokenElapsed(0)).toBe(60_000);
  expect(untilNextSpokenElapsed(158_000)).toBe(22_000);
  expect(untilNextSpokenElapsed(-5_000)).toBe(65_000);
});

test("a waiting header reads its status, then the elapsed time", async () => {
  const row = await header({
    status: { kind: "waiting", since: secondsAgo(158), waitingOn: "you", label: "Waiting on you" },
  });
  try {
    expect(row.label()).toBe(
      `Waiting on you, ${t("timeline.turnSummaryModel.minutes", { count: 2 })}`,
    );
    // The visible row is unchanged: the status, then the separated live time.
    expect(row.button().textContent).toContain(
      `Waiting on you · ${t("timeline.turnSummaryModel.minutesSeconds", { minutes: 2, seconds: 38 })}`,
    );
    const elapsed = [...row.button().querySelectorAll("span")].find((node) =>
      node.textContent?.startsWith(" · "),
    );
    expect(elapsed?.getAttribute("aria-hidden")).toBe("true");
  } finally {
    await row.view.unmount();
  }
});

test("the first minute reads the status alone", async () => {
  const row = await header({ status: { kind: "working", since: secondsAgo(8) } });
  try {
    expect(row.label()).toBe(t("native.timeline.messages.working"));
  } finally {
    await row.view.unmount();
  }
});

test("paused, worked, failed and interrupted headers read without separators", async () => {
  const cases: Array<[Omit<Props, "items" | "children">, string]> = [
    [
      { status: { kind: "paused", durationMs: 8_000 } },
      `${t("native.timeline.messages.paused")}, ${t("timeline.turnSummaryModel.seconds", { count: 8 })}`,
    ],
    [
      {
        status: { kind: "worked", durationMs: 40_000 },
        outcome: "cancelled",
        facets: {
          replace: [
            { id: "memories", summarize: () => ({ content: "2 saved · 1 updated" }) },
            { id: "named", summarize: () => ({ content: "3×", ariaLabel: "Three retries" }) },
            { id: "drawn", summarize: () => ({ content: <b>drawn</b> }) },
          ],
        },
      },
      `${t("native.timeline.messages.workedFor")} ${t("timeline.turnSummaryModel.seconds", { count: 40 })}, 2 saved, 1 updated, Three retries, ${t("timeline.turnSummary.interruptedAlone")}`,
    ],
    [{ outcome: "failed", failureText: "The build failed" }, "The build failed"],
  ];
  for (const [props, expected] of cases) {
    const row = await header(props);
    try {
      expect(row.label()).toBe(expected);
    } finally {
      await row.view.unmount();
    }
  }
});

test("a compacted live turn says what its end mark means", async () => {
  const row = await header({
    status: { kind: "working", since: secondsAgo(8) },
    contextCompactionCount: 1,
  });
  try {
    expect(row.label()).toBe(
      `${t("native.timeline.messages.working")}, ${t("timeline.turnSummary.contextCompactedExpandForDetails")}`,
    );
  } finally {
    await row.view.unmount();
  }
});

test("a host's live header keeps the platform's own reading", async () => {
  const row = await header({ liveHeader: <i>Reading files</i>, items: [] });
  try {
    expect(row.label()).toBeNull();
  } finally {
    await row.view.unmount();
  }
});

test("the label changes once a minute while the visible time ticks every second", async () => {
  await withVirtualClock(async () => {
    const row = await header({ status: { kind: "working", since: secondsAgo(55) } });
    try {
      const working = t("native.timeline.messages.working");
      const labels = new Set<string | null>([row.label()]);
      const texts = new Set<string | null>([row.button().textContent]);
      for (let second = 0; second < 70; second += 1) {
        await act(async () => jest.advanceTimersByTime(1_000));
        labels.add(row.label());
        texts.add(row.button().textContent);
      }
      expect([...labels]).toEqual([
        working,
        `${working}, ${t("timeline.turnSummaryModel.minutes", { count: 1 })}`,
        `${working}, ${t("timeline.turnSummaryModel.minutes", { count: 2 })}`,
      ]);
      expect(texts.size).toBeGreaterThan(60);
    } finally {
      await row.view.unmount();
    }
  });
});
