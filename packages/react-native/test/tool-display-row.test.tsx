import { expect, mock, test } from "bun:test";
import {
  createElement,
  forwardRef,
  useImperativeHandle,
  type ComponentType,
  type ReactNode,
} from "react";
import type { ToolDisplayItem } from "@opengeni/react/session";
import type {
  ToolDisplayComponentProps,
  ToolDisplayComponents,
  ToolDisplaySend,
} from "@opengeni/react/tool-display-model";
import { actRun, registerDom, renderComponent } from "../../react/test/render-hook";

/*
 * Tool result displays on React Native take the same registry and hand the
 * host component the same props as on the web (see the web
 * tool-display.test.tsx). Host components are DOM stand-ins.
 */
function host(tag: string) {
  return function Host(props: { children?: ReactNode; accessibilityRole?: string }) {
    return createElement(tag, { "data-role": props.accessibilityRole }, props.children);
  };
}

const opened: string[] = [];
mock.module("react-native", () => {
  const TextInput = forwardRef(function TextInput(_props: Record<string, unknown>, ref) {
    useImperativeHandle(ref, () => ({ clear: () => undefined, focus: () => undefined }));
    return createElement("input");
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    accessibilityRole?: string;
  }) {
    return createElement(
      "button",
      { type: "button", onClick: () => props.onPress?.(), "data-role": props.accessibilityRole },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: host("div"),
    Text: host("span"),
    ScrollView: host("div"),
    ActivityIndicator: () => null,
    Pressable,
    TextInput,
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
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
    Linking: {
      openURL: async (url: string) => {
        opened.push(url);
      },
    },
    Share: { share: async () => ({}) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

registerDom();

const { NativeToolDisplayRow } = (await import("../src/timeline/tool-display-row")) as {
  NativeToolDisplayRow: ComponentType<{ item: ToolDisplayItem }>;
};
const { ToolDisplayProvider } = await import("@opengeni/react/tool-display-model");

const weather = {
  component: "weather-card",
  props: { city: "Oslo", celsius: 4 },
  fallback: { label: "Weather in Oslo", url: "https://example.com/weather/oslo" },
};
const item: ToolDisplayItem = {
  kind: "tool-display",
  id: "evt-display",
  turnId: "T1",
  callId: "call-weather",
  display: weather,
  occurredAt: new Date(0).toISOString(),
};

function render(components: ToolDisplayComponents, send?: ToolDisplaySend) {
  return renderComponent(
    <ToolDisplayProvider components={components} send={send}>
      <NativeToolDisplayRow item={item} />
    </ToolDisplayProvider>,
  );
}

test("the same registry key draws the host component with the same props as on the web", async () => {
  const seen: ToolDisplayComponentProps[] = [];
  const sends: Array<[string, unknown]> = [];
  function WeatherCard(props: ToolDisplayComponentProps) {
    seen.push(props);
    return createElement(
      "button",
      { onClick: () => void props.send?.("Pick Oslo", { modelContext: "picked: Oslo" }) },
      String(props.props.city),
    );
  }
  const view = await render({ "weather-card": WeatherCard }, async (text, options) => {
    sends.push([text, options]);
    return true;
  });
  try {
    expect(view.container.textContent).toBe("Oslo");
    expect(seen.at(-1)).toMatchObject({
      props: weather.props,
      component: "weather-card",
      callId: "call-weather",
      readOnly: false,
    });
    await actRun(() => view.container.querySelector("button")!.click());
    expect(sends).toEqual([["Pick Oslo", { modelContext: "picked: Oslo" }]]);
  } finally {
    await view.unmount();
  }
});

test("an unregistered key draws the fallback as an ordinary link", async () => {
  const view = await render({ other: () => null });
  try {
    const link = view.container.querySelector('[data-role="link"]') as HTMLElement;
    expect(link.textContent).toBe("Weather in Oslo");
    await actRun(() => link.click());
    expect(opened).toEqual(["https://example.com/weather/oslo"]);
  } finally {
    await view.unmount();
  }
});
