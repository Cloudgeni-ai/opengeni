import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement, type ReactNode } from "react";
import { flush, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Bendik (30 Nov 2026): the model picker's sheet could only be pulled down by
 * its small grabber, and tapping the grabber did nothing. Every BottomSheet
 * now moves with a downward drag that starts on its grabber, its header or a
 * list scrolled to the top, closes on distance or a flick, and closes when
 * the grabber is tapped.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins, and PanResponder hands back its config so the test can drive it.
 */
type Gesture = { dx: number; dy: number; vx: number; vy: number };
type Handlers = Record<string, (event: unknown, gesture: Gesture) => unknown>;
type HostProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  onPress?: () => void;
  onAccessibilityEscape?: () => void;
  onTouchStart?: (event: unknown) => void;
  onScroll?: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
} & Record<string, unknown>;

const hosts = new Map<string, HostProps>();
function host(kind: string) {
  return function Host(props: HostProps) {
    const key = props.accessibilityLabel ? `${kind}:${props.accessibilityLabel}` : kind;
    hosts.set(key, props);
    return createElement("div", { "data-kind": kind }, props.children);
  };
}
class AnimatedValue {
  value = 0;
  setValue(value: number) {
    this.value = value;
  }
  interpolate() {
    return this;
  }
}
const springs: number[] = [];
mock.module("react-native", () => ({
  View: host("view"),
  Pressable: (props: HostProps) => {
    const label = props.accessibilityLabel;
    // The backdrop and the grabber share the Close label; keep both.
    hosts.set(hosts.has(`button:${label}`) ? `grabber:${label}` : `button:${label}`, props);
    return createElement("button", null, props.children);
  },
  ScrollView: host("scroll"),
  Modal: host("modal"),
  KeyboardAvoidingView: host("view"),
  Animated: {
    View: (props: HostProps) => host("sheet")(props),
    Value: AnimatedValue,
    add: () => new AnimatedValue(),
    multiply: () => new AnimatedValue(),
    timing: () => ({ start: () => {} }),
    spring: (_value: unknown, config: { toValue: number }) => ({
      start: () => springs.push(config.toValue),
    }),
  },
  Easing: { bezier: () => (x: number) => x, in: () => (x: number) => x, quad: (x: number) => x },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false },
  // The handlers are the config itself, so the test can drive the gesture.
  PanResponder: { create: (config: Handlers) => ({ panHandlers: config }) },
  useWindowDimensions: () => ({ width: 393, height: 852, fontScale: 1 }),
  Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

registerDom();
const { BottomSheet, BottomSheetScrollView, claimsSheetDrag, sheetDragDismisses } =
  await import("../src/timeline/sheet");

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  hosts.clear();
  springs.length = 0;
});

async function openSheet(content: ReactNode) {
  const closes: string[] = [];
  const rendered = await renderComponent(
    <BottomSheet open onClose={() => closes.push("close")} accessibilityLabel="Model">
      {content}
    </BottomSheet>,
  );
  unmount = rendered.unmount;
  await flush();
  const sheet = hosts.get("sheet:Model")!;
  expect(sheet).toBeDefined();
  const pan = sheet as unknown as Handlers;
  const gesture = (dy: number, vy = 0, dx = 0): Gesture => ({ dx, dy, vx: 0, vy });
  return {
    closes,
    sheet,
    /** A touch that starts on the sheet (header, grabber, a row) and drags. */
    claims: (dy: number, dx = 0, startInList?: HostProps) => {
      pan.onStartShouldSetPanResponderCapture!({}, gesture(0));
      startInList?.onTouchStart?.({});
      return pan.onMoveShouldSetPanResponderCapture!({}, gesture(dy, 0, dx)) === true;
    },
    release: (dy: number, vy: number) => {
      pan.onPanResponderMove!({}, gesture(dy, vy));
      pan.onPanResponderRelease!({}, gesture(dy, vy));
    },
  };
}

describe("bottom sheet drag", () => {
  test("a drag is taken only downward, past the slop, and not from a list that can scroll up", () => {
    expect(claimsSheetDrag({ dx: 0, dy: 4, inScroll: false, scrollTop: 0 })).toBe(false);
    expect(claimsSheetDrag({ dx: 0, dy: -30, inScroll: false, scrollTop: 0 })).toBe(false);
    expect(claimsSheetDrag({ dx: 40, dy: 12, inScroll: false, scrollTop: 0 })).toBe(false);
    expect(claimsSheetDrag({ dx: 2, dy: 12, inScroll: false, scrollTop: 0 })).toBe(true);
    expect(claimsSheetDrag({ dx: 2, dy: 12, inScroll: true, scrollTop: 0 })).toBe(true);
    expect(claimsSheetDrag({ dx: 2, dy: 12, inScroll: true, scrollTop: 120 })).toBe(false);
  });

  test("letting go closes on distance or a downward flick, never on a flick back up", () => {
    expect(sheetDragDismisses(40, 0.1)).toBe(false);
    expect(sheetDragDismisses(120, 0)).toBe(true);
    expect(sheetDragDismisses(30, 0.8)).toBe(true);
    expect(sheetDragDismisses(200, -0.6)).toBe(false);
  });

  test("the whole sheet, not only the grabber, follows a downward drag from its header", async () => {
    const sheet = await openSheet(createElement("span", null, "Model"));
    // A drag that starts on the header or a row moves the sheet.
    expect(sheet.claims(14)).toBe(true);
    expect(sheet.claims(14, 40)).toBe(false);
    expect(sheet.claims(-14)).toBe(false);
  });

  test("a list scrolled to its top hands a pull-down to the sheet; scrolled down, it scrolls", async () => {
    const sheet = await openSheet(createElement(BottomSheetScrollView, null, "rows"));
    const list = hosts.get("scroll")!;
    expect(sheet.claims(14, 0, list)).toBe(true);
    list.onScroll!({ nativeEvent: { contentOffset: { y: 240 } } });
    expect(sheet.claims(14, 0, list)).toBe(false);
    // The same drag from the header still moves the sheet.
    expect(sheet.claims(14)).toBe(true);
    list.onScroll!({ nativeEvent: { contentOffset: { y: 0 } } });
    expect(sheet.claims(14, 0, list)).toBe(true);
  });

  test("a short pull springs back, a long pull or a flick closes", async () => {
    const sheet = await openSheet(null);
    sheet.release(40, 0.1);
    expect(sheet.closes).toEqual([]);
    expect(springs).toEqual([0]);
    sheet.release(30, 1.2);
    expect(sheet.closes).toEqual(["close"]);
    sheet.release(160, 0);
    expect(sheet.closes).toEqual(["close", "close"]);
  });

  test("tapping the grabber closes the sheet, and VoiceOver's escape does too", async () => {
    const sheet = await openSheet(null);
    const grabber = hosts.get("grabber:Close");
    expect(grabber?.accessibilityRole).toBe("button");
    grabber!.onPress!();
    expect(sheet.closes).toEqual(["close"]);
    sheet.sheet.onAccessibilityEscape!();
    expect(sheet.closes).toEqual(["close", "close"]);
  });
});
