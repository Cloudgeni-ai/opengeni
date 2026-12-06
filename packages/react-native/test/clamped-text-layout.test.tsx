import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, createElement, useEffect, useRef, useState, type ReactNode } from "react";
import {
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";

/*
 * The six-line clamp has to settle the way iOS reports text layout, not only
 * the way Android does. On iOS a Text reports its lines (onTextLayout) only
 * when it is laid out again, which happens when its text, width or line limit
 * changes, and a View's onLayout arrives after its text has been laid out.
 * A re-render alone, or attaching a handler later, reports nothing.
 *
 * Host components are DOM stand-ins modelling exactly that, with one screen
 * width every full-width view and text gets. A line holds width / 8
 * characters.
 */
let screenWidth = 390;
let setScreenWidth: (width: number) => void = () => {};

type HostProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityElementsHidden?: boolean;
  numberOfLines?: number;
  onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void;
  onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
};
function textOf(children: ReactNode): string {
  if (children === null || children === undefined || typeof children === "boolean") return "";
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (typeof children === "object") return "";
  return String(children);
}
function HostView(props: HostProps) {
  const reported = useRef<number | null>(null);
  const { onLayout } = props;
  useEffect(() => {
    if (reported.current === screenWidth) return;
    reported.current = screenWidth;
    onLayout?.({ nativeEvent: { layout: { width: screenWidth, height: 0 } } });
  });
  return createElement(
    "div",
    { "aria-label": props.accessibilityLabel, "data-role": props.accessibilityRole },
    props.children,
  );
}
function HostText(props: HostProps) {
  const text = textOf(props.children);
  const laidOut = useRef<string | null>(null);
  const { onTextLayout, numberOfLines } = props;
  useEffect(() => {
    const pass = `${screenWidth}|${numberOfLines ?? ""}|${text}`;
    if (laidOut.current === pass) return;
    laidOut.current = pass;
    const whole = Math.max(1, Math.ceil(text.length / Math.floor(screenWidth / 8)));
    const length = numberOfLines ? Math.min(numberOfLines, whole) : whole;
    onTextLayout?.({ nativeEvent: { lines: Array.from({ length }) } });
  });
  return createElement(
    "span",
    {
      "aria-hidden": props.accessibilityElementsHidden ? "true" : undefined,
      "data-lines": numberOfLines,
    },
    props.children,
  );
}

mock.module("react-native", () => ({
  View: HostView,
  Text: HostText,
  ScrollView: HostView,
  ActivityIndicator: () => createElement("i"),
  Pressable(props: { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string }) {
    return createElement(
      "button",
      { type: "button", onClick: () => props.onPress?.(), "aria-label": props.accessibilityLabel },
      props.children,
    );
  },
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: screenWidth, height: 844, fontScale: 1, scale: 3 }),
}));
mock.module("react-native-svg", () => {
  const nothing = () => null;
  return {
    default: nothing,
    Circle: nothing,
    Line: nothing,
    Path: nothing,
    Polyline: nothing,
    Rect: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: HostView, Text: HostText, ScrollView: HostView },
  cancelAnimation: () => undefined,
  Easing: { linear: (value: number) => value, inOut: () => (value: number) => value },
  FadeIn: layoutAnimation,
  FadeOut: layoutAnimation,
  LinearTransition: layoutAnimation,
  interpolateColor: () => "#000",
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { ClampedText } = await import("../src/timeline/decision-card");

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  const current = mounted;
  mounted = null;
  await current?.unmount();
  screenWidth = 390;
});

function Screen({ text }: { text: string }) {
  const [width, setWidth] = useState(screenWidth);
  screenWidth = width;
  setScreenWidth = setWidth;
  return createElement(ClampedText, {
    text,
    lines: 6,
    style: {},
    showAll: "Show all",
    showLess: "Show less",
  });
}

const visible = (text: string) =>
  [...mounted!.container.querySelectorAll("span:not([aria-hidden])")].find(
    (entry) => entry.textContent === text,
  )!;
const toggle = (label: string) =>
  [...mounted!.container.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === label,
  );

// 390 / 8 = 48 characters a line: 400 characters is nine lines; at 1200 it is
// three (150 a line).
const long = "x".repeat(400);

describe("ClampedText with iOS text layout", () => {
  test("settles on the first layout: a long text is clamped to six lines with Show all", async () => {
    mounted = await renderComponent(createElement(Screen, { text: long }));
    await flush();
    expect(visible(long).getAttribute("data-lines")).toBe("6");
    expect(toggle("Show all")).toBeDefined();
    await act(async () => toggle("Show all")!.click());
    expect(visible(long).getAttribute("data-lines")).toBeNull();
    expect(toggle("Show less")).toBeDefined();
  });

  test("a text that fits offers no toggle", async () => {
    mounted = await renderComponent(createElement(Screen, { text: "x".repeat(100) }));
    await flush();
    expect(toggle("Show all")).toBeUndefined();
  });

  test("follows width changes both ways, as on rotation", async () => {
    screenWidth = 1200;
    mounted = await renderComponent(createElement(Screen, { text: long }));
    await flush();
    expect(toggle("Show all")).toBeUndefined();

    await act(async () => setScreenWidth(390));
    await flush();
    expect(visible(long).getAttribute("data-lines")).toBe("6");
    expect(toggle("Show all")).toBeDefined();

    await act(async () => setScreenWidth(1200));
    await flush();
    expect(toggle("Show all")).toBeUndefined();
  });
});
