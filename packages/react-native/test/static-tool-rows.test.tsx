import { expect, mock, test } from "bun:test";
import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  type ComponentType,
  type ReactNode,
} from "react";
import type { ActivityItem, ToolCallItem } from "@opengeni/react/session";
import { registerDom, renderComponent } from "../../react/test/render-hook";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";

/*
 * `OpenGeniReactNativeProvider` `toolRows="static"`, as on the web: every
 * tool-call row is a single line that never opens, except a row that shows a
 * failure or one that opens on its result. Non-tool rows and the default are
 * unchanged. Also: a skill row takes the title the timeline already knows.
 * Host components are DOM stand-ins.
 */
function host(tag: string) {
  return function Host(props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    testID?: string;
    numberOfLines?: number;
    style?: any;
  }) {
    return createElement(
      tag,
      {
        "data-lines": props.numberOfLines,
        "data-wrap": [props.style].flat(3).some((style) => style?.flexWrap === "wrap") || undefined,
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
    useImperativeHandle(ref, () => ({ clear: () => undefined, focus: () => undefined }));
    return createElement("input", { "aria-label": props.accessibilityLabel });
  });
  function Pressable(props: {
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { checked?: boolean; expanded?: boolean };
  }) {
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        onClick: () => props.onPress?.(),
        "aria-label": props.accessibilityLabel,
        "aria-expanded": props.accessibilityState?.expanded,
        "data-role": props.accessibilityRole,
        "data-checked": props.accessibilityState?.checked ? "true" : undefined,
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
    TextInput,
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    // Bun keeps one "react-native" module per test process: expose every
    // export a later test file's component graph links against.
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
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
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
  KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
  useAnimatedKeyboard: () => ({ state: { value: 2 }, height: { value: 0 } }),
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));

registerDom();

const { ActivityRow, NativeActivityOptionsProvider } =
  (await import("../src/timeline/activity")) as {
    ActivityRow: ComponentType<{ item: ActivityItem }>;
    NativeActivityOptionsProvider: ComponentType<{ value: object; children: ReactNode }>;
  };
const { ActivityDisclosure } = (await import("../src/timeline/primitives")) as {
  ActivityDisclosure: ComponentType<{
    icon: string;
    title: string;
    defaultOpen?: boolean;
    children?: ReactNode;
  }>;
};
const { NativeToolRowsProvider } = (await import("../src/timeline/tool-rows")) as {
  NativeToolRowsProvider: ComponentType<{ value: "expandable" | "static"; children: ReactNode }>;
};
const { OpenGeniReactNativeProvider } = await import("../src/environment");
const { SessionToolCallRow } = await import("../src/session-view/timeline-rows");
const { DEFAULT_OPENGENI_NATIVE_LABELS, DEFAULT_OPENGENI_NATIVE_THEME } =
  await import("../src/presentation");
const { useOpenGeniText } = await import("@opengeni/react/messages");
const { knownSkillTitles } = await import("@opengeni/react/timeline-model");

function toolItem(overrides: Partial<ToolCallItem>): ToolCallItem {
  return {
    kind: "tool-call",
    id: "tc-1",
    turnId: "turn-1",
    callId: "call-1",
    name: "exec_command",
    arguments: {},
    output: undefined,
    raw: undefined,
    status: "complete",
    occurredAt: new Date(0).toISOString(),
    ...overrides,
  } as ToolCallItem;
}

const command = toolItem({
  id: "cmd",
  arguments: JSON.stringify({ cmd: "ls" }),
  output: "README.md\nsrc",
});
const failedCommand = toolItem({
  id: "failed",
  arguments: JSON.stringify({ cmd: "npm test" }),
  output: "build exploded",
  status: "failed",
});
const badExit = toolItem({
  id: "exit",
  arguments: JSON.stringify({ cmd: "npm test" }),
  output: "Process exited with code 1\nOutput:\nassertion failed",
});
const thought = {
  kind: "reasoning",
  id: "thought",
  turnId: "turn-1",
  text: "Checking the files first.",
  streaming: false,
  occurredAt: new Date(0).toISOString(),
} as ActivityItem;

function toggles(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('button[data-role="button"]')];
}

function rows(items: ActivityItem[]) {
  return (
    <>
      {items.map((item) => (
        <ActivityRow key={item.id} item={item} />
      ))}
    </>
  );
}

const asStatic = (node: ReactNode) => (
  <NativeToolRowsProvider value="static">{node}</NativeToolRowsProvider>
);

test("by default a tool-call row with details opens", async () => {
  const view = await renderComponent(rows([command]));
  const [row] = toggles(view.container);
  expect(row).toBeDefined();
  await act(async () => row!.click());
  expect(view.container.textContent).toContain("README.md");
  await view.unmount();
});

test("static keeps a tool-call row a line without a toggle", async () => {
  const view = await renderComponent(asStatic(rows([command])));
  expect(view.container.textContent).toContain("Looked through files");
  expect(toggles(view.container)).toHaveLength(0);
  expect(view.container.textContent).not.toContain("README.md");
  await view.unmount();
});

test("static still lets a failed row and a bad exit open to show the error", async () => {
  const view = await renderComponent(asStatic(rows([command, failedCommand, badExit])));
  const open = toggles(view.container);
  expect(open).toHaveLength(2);
  await act(async () => {
    for (const row of open) row.click();
  });
  expect(view.container.textContent).toContain("build exploded");
  expect(view.container.textContent).toContain("assertion failed");
  await view.unmount();
});

test("static leaves reasoning and other non-tool rows alone", async () => {
  const view = await renderComponent(asStatic(rows([thought, command])));
  expect(toggles(view.container)).toHaveLength(1);
  await view.unmount();
});

test("static applies to a custom renderer, which keeps a row that opens on its result", async () => {
  const options = {
    toolRenderers: {
      detail_tool: () => (
        <ActivityDisclosure icon="wrench" title="detail">
          <span>hidden detail</span>
        </ActivityDisclosure>
      ),
      result_tool: () => (
        <ActivityDisclosure icon="image" title="result" defaultOpen>
          <span>the result</span>
        </ActivityDisclosure>
      ),
    },
  };
  const view = await renderComponent(
    asStatic(
      <NativeActivityOptionsProvider value={options}>
        {rows([
          toolItem({ id: "d", name: "detail_tool" }),
          toolItem({ id: "r", name: "result_tool" }),
        ])}
      </NativeActivityOptionsProvider>,
    ),
  );
  expect(view.container.textContent).toContain("the result");
  expect(toggles(view.container)).toHaveLength(1);
  expect(view.container.textContent).not.toContain("hidden detail");
  await view.unmount();
});

test("OpenGeniReactNativeProvider passes toolRows to the timeline", async () => {
  const storage = new Map<string, string>();
  const adapters: OpenGeniReactNativeAdapters = {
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
    crypto: { randomUUID: () => crypto.randomUUID(), sha256Hex: async () => "00".repeat(32) },
    files: {
      pickDocuments: async () => [],
      pickImages: async () => [],
      readBytes: async () => new Uint8Array(),
    },
    fetch: globalThis.fetch,
  };
  const view = await renderComponent(
    <OpenGeniReactNativeProvider adapters={adapters} toolRows="static">
      {rows([command, failedCommand])}
    </OpenGeniReactNativeProvider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.container.textContent).toContain("Looked through files");
  expect(toggles(view.container)).toHaveLength(1);
  await view.unmount();
  // The provider restores the real `document` one tick after unmounting.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("a declined call shows its whole outcome, on its own line when it must", async () => {
  const declined = toolItem({
    id: "declined",
    name: "shop__update_delivery_address",
    display: { toolName: "update_delivery_address", title: "Update delivery address for order" },
    approvalRejected: "automatic",
  });
  const view = await renderComponent(rows([declined, command]));
  const outcome = view.container.querySelector('[data-testid="activity-row-preview"]')!;
  expect(outcome.textContent!.length).toBeGreaterThan(0);
  expect(outcome.querySelector("[data-lines]")).toBeNull();
  expect(outcome.parentElement!.getAttribute("data-wrap")).toBe("true");
  // Only the declined row wraps.
  expect(view.container.querySelectorAll("[data-wrap]")).toHaveLength(1);
  await view.unmount();
});

/* OpenGeniNativeSessionView draws each tool call through `SessionToolCallRow`. */
function SessionRows({
  items,
  renderTool,
}: {
  items: ToolCallItem[];
  renderTool?: (item: ToolCallItem) => ReactNode;
}) {
  const labels = DEFAULT_OPENGENI_NATIVE_LABELS(useOpenGeniText());
  return (
    <>
      {items.map((item) => (
        <SessionToolCallRow
          compact={false}
          item={item}
          key={item.id}
          labels={labels}
          renderTool={renderTool}
          theme={DEFAULT_OPENGENI_NATIVE_THEME}
        />
      ))}
    </>
  );
}

test("the session view keeps a clean row static but opens a failed row and a bad exit", async () => {
  const view = await renderComponent(
    asStatic(<SessionRows items={[command, failedCommand, badExit]} />),
  );
  const open = toggles(view.container);
  expect(open).toHaveLength(2);
  await act(async () => {
    for (const row of open) row.click();
  });
  expect(view.container.textContent).toContain("build exploded");
  expect(view.container.textContent).toContain("assertion failed");
  await view.unmount();
});

test("the session view's default still opens a clean row", async () => {
  const view = await renderComponent(<SessionRows items={[command]} />);
  expect(toggles(view.container)).toHaveLength(1);
  await view.unmount();
});

test("the session view applies static to a renderTool row", async () => {
  const view = await renderComponent(
    asStatic(
      <SessionRows
        items={[command]}
        renderTool={() => (
          <ActivityDisclosure icon="wrench" title="custom">
            <span>hidden detail</span>
          </ActivityDisclosure>
        )}
      />,
    ),
  );
  expect(view.container.textContent).toContain("custom");
  expect(toggles(view.container)).toHaveLength(0);
  await view.unmount();
});

test("a skill's reference read shows the title the timeline already knows", async () => {
  const files = (path: string, content: string) => ({
    content: [{ type: "text", text: JSON.stringify({ files: [{ path, content }] }) }],
  });
  const plainRead = toolItem({
    id: "plain",
    name: "skill_read",
    arguments: { skill: "workplace-safety" },
    output: files("SKILL.md", "---\nname: workplace-safety\n---\n# Working safely"),
  });
  const referenceRead = toolItem({
    id: "reference",
    name: "skill_read",
    arguments: { skill: "workplace-safety", paths: ["references/site-plan.md"] },
    output: files("references/site-plan.md", "# Site plan"),
  });
  const view = await renderComponent(
    <NativeActivityOptionsProvider
      value={{ skillTitles: knownSkillTitles([plainRead, referenceRead]) }}
    >
      {rows([plainRead, referenceRead])}
    </NativeActivityOptionsProvider>,
  );
  expect(view.container.textContent).toContain("Working safely · site-plan.md");
  expect(view.container.textContent).not.toContain("Workplace safety");
  await view.unmount();
});
