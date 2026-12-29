import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  cloneElement,
  act,
  createElement,
  useEffect,
  useImperativeHandle,
  useRef,
  type ReactNode,
  type Ref,
} from "react";
import { OpenGeniApiError, type ToolActionReview, type ToolReviewEdits } from "@opengeni/sdk";
import type { PendingApproval, StandingApproval } from "@opengeni/react/session";
import {
  flush,
  registerDom,
  renderComponent,
  type RenderedComponent,
} from "../../react/test/render-hook";

/*
 * The standard approval card on React Native, as on the web: a quiet status
 * line, the action as the heading, up to three named records, one calm
 * consequence line, then the details label over value; Decline and Approve
 * side by side, Approve on the trailing side; several waiting read as one
 * stack with a pager.
 *
 * Bun cannot parse react-native's Flow sources, so host components are DOM
 * stand-ins. A Text lays itself out as one line per 40 characters and reports
 * it through onTextLayout, so clamping can be read off `data-lines`.
 */
type HostProps = {
  children?: ReactNode;
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityElementsHidden?: boolean;
  numberOfLines?: number;
  onTextLayout?: (event: { nativeEvent: { lines: unknown[] } }) => void;
};
function textOf(children: ReactNode): string {
  if (children === null || children === undefined || typeof children === "boolean") return "";
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (typeof children === "object") return "";
  return String(children);
}
function hostElement(tag: string) {
  return function Host(props: HostProps) {
    return createElement(
      tag,
      {
        "aria-label": props.accessibilityLabel,
        "data-role": props.accessibilityRole,
      },
      props.children,
    );
  };
}
function HostText(props: HostProps) {
  const { onTextLayout, children } = props;
  useEffect(() => {
    if (!onTextLayout) return;
    const length = Math.max(1, Math.ceil(textOf(children).length / 40));
    onTextLayout({ nativeEvent: { lines: Array.from({ length }) } });
  });
  return createElement(
    "span",
    {
      "aria-label": props.accessibilityLabel,
      "data-role": props.accessibilityRole,
      "aria-hidden": props.accessibilityElementsHidden ? "true" : undefined,
      "data-lines": props.numberOfLines,
    },
    children,
  );
}

/** Where a measured view is on screen, for the rows that wait until they are near it. */
let measuredTop = 0;
type LayoutEvent = { nativeEvent: { layout: { height: number } } };
function HostView(
  props: HostProps & { ref?: Ref<unknown>; onLayout?: (event: LayoutEvent) => void },
) {
  const { ref, onLayout } = props;
  useImperativeHandle(ref, () => ({
    measureInWindow: (done: (x: number, y: number, width: number, height: number) => void) =>
      done(0, measuredTop, 390, 80),
  }));
  const laidOut = useRef(false);
  useEffect(() => {
    if (ref && !laidOut.current) onLayout?.({ nativeEvent: { layout: { height: 80 } } });
    laidOut.current = true;
  });
  return createElement(
    "div",
    { "aria-label": props.accessibilityLabel, "data-role": props.accessibilityRole },
    props.children,
  );
}

/** Where scrolling areas were sent, in order. */
const scrolledTo: number[] = [];
function HostScroll({ ref, ...props }: HostProps & { ref?: { current: unknown } }) {
  if (ref) ref.current = { scrollTo: ({ y }: { y: number }) => scrolledTo.push(y) };
  return hostScroll(props);
}
const hostScroll = hostElement("div");

/** The text fields drawn last, by their test id. */
const typedFields = new Map<string, { value: string; onChangeText: (text: string) => void }>();
/** The row last drawn with actions for a screen reader: what it says and offers. */
let spokenRow: SpokenRow | undefined;
type SpokenRow = {
  accessibilityActions?: { name: string; label?: string }[];
  onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
};
mock.module("react-native", () => {
  function Pressable(
    props: SpokenRow & {
      children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
      onPress?: () => void;
      disabled?: boolean;
      accessibilityLabel?: string;
      accessibilityRole?: string;
      accessibilityState?: { busy?: boolean; expanded?: boolean };
    },
  ) {
    if (props.accessibilityActions) spokenRow = props;
    return createElement(
      "button",
      {
        type: "button",
        disabled: props.disabled,
        // The innermost control takes a press here, never the row behind it too.
        onClick: (event: { stopPropagation: () => void }) => {
          event.stopPropagation();
          props.onPress?.();
        },
        "aria-label": props.accessibilityLabel,
        "aria-busy": props.accessibilityState?.busy ? "true" : undefined,
        "aria-expanded": props.accessibilityState?.expanded,
        "data-role": props.accessibilityRole,
      },
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
    );
  }
  return {
    View: HostView,
    Text: HostText,
    ScrollView: HostScroll,
    ActivityIndicator: () => createElement("i", { "data-spinner": "" }),
    Pressable,
    TextInput: (props: { testID?: string; value?: string }) => {
      if (props.testID) typedFields.set(props.testID, props as never);
      return createElement("input", {
        "data-testid": props.testID,
        value: props.value,
        readOnly: true,
      });
    },
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: hostElement("div"),
    KeyboardAvoidingView: hostElement("div"),
    Animated: {
      View: hostElement("div"),
      Value: class AnimatedValue {
        listeners = new Map<string, (state: { value: number }) => void>();
        interpolate() {
          return 0;
        }
        addListener(listener: (state: { value: number }) => void) {
          const id = String(this.listeners.size + 1);
          this.listeners.set(id, listener);
          return id;
        }
        removeListener(id: string) {
          this.listeners.delete(id);
        }
        setValue(value: number) {
          for (const listener of [...this.listeners.values()]) listener({ value });
        }
      },
      timing: () => ({ start: () => {} }),
    },
    Easing: { out: () => (value: number) => value, cubic: (value: number) => value },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActionSheetIOS: { showActionSheetWithOptions: () => {} },
    Alert: { alert: () => {} },
    AppState: { addEventListener: () => ({ remove: () => {} }), currentState: "active" },
    FlatList: hostElement("div"),
    Image: hostElement("img"),
    Linking: { openURL: async () => {} },
    Share: { share: async () => ({}) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});
/** The icon paths drawn since the last reset. */
const drawnPaths = new Set<string>();
mock.module("react-native-svg", () => {
  const nothing = () => null;
  const Svg = (props: { children?: ReactNode }) => createElement("i", null, props.children);
  const Path = (props: { d?: string }) => {
    if (props.d) drawnPaths.add(props.d);
    return null;
  };
  return {
    default: Svg,
    Circle: nothing,
    Defs: nothing,
    Line: nothing,
    LinearGradient: nothing,
    Path,
    Polyline: nothing,
    Rect: nothing,
    Stop: nothing,
  };
});
const layoutAnimation = { duration: () => layoutAnimation, delay: () => layoutAnimation };
mock.module("react-native-reanimated", () => ({
  default: { View: hostElement("div"), Text: HostText, ScrollView: hostElement("div") },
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

const { iconNodes } = await import("../src/timeline/icon-nodes.generated");
const { ApprovalStrip } = await import("../src/timeline/decisions");
const { offsetShowingLine } = await import("../src/timeline/decisions/caret-in-view");

let mounted: RenderedComponent | null = null;
afterEach(async () => {
  const current = mounted;
  mounted = null;
  await current?.unmount();
});

const item = (id: string): PendingApproval =>
  ({
    id,
    name: "mail__archive_messages",
    arguments: { query: "label:newsletters" },
    display: { toolName: "archive_messages", title: "Archive Messages" },
  }) as PendingApproval;

function review(id: string, overrides: Partial<ToolActionReview> = {}): ToolActionReview {
  return {
    version: 1,
    id,
    actionDigest: "",
    revision: "host",
    status: "pending",
    title: `Archive 5 newsletters (${id})`,
    consequence: "They leave the inbox for every person on the shared mailbox.",
    consequenceKind: "external",
    selectionCount: 5,
    selectionKind: "messages",
    samples: [
      { id: "m1", title: "Weekly digest", provenance: "host" },
      { id: "m2", title: "Product news", provenance: "host" },
      { id: "m3", title: "Release notes", provenance: "host" },
    ],
    effects: [],
    fields: [
      { path: "folder", key: "folder", label: "Folder", preview: "Newsletters", truncated: false },
    ],
    moreFields: 0,
    reason: "",
    createdAt: "",
    updatedAt: "",
    approveLabel: "Archive",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...overrides,
  } as ToolActionReview;
}

const text = () => mounted!.container.textContent ?? "";
const buttons = () => [...mounted!.container.querySelectorAll("button")];
const button = (label: string) => buttons().find((entry) => entry.textContent?.trim() === label);
const strip = (
  approvals: PendingApproval[],
  options: {
    overrides?: Partial<ToolActionReview>;
    allowApproveAll?: boolean;
    onDecide?: (id: string, decision: "approve" | "reject") => Promise<void | false>;
    standingApproval?: StandingApproval;
  } = {},
) =>
  createElement(ApprovalStrip, {
    approvals,
    allowApproveAll: options.allowApproveAll,
    standingApproval: options.standingApproval,
    loadReview: async (approval: PendingApproval) => review(approval.id, options.overrides),
    onDecide: options.onDecide ?? (async () => {}),
  });

describe("the standard approval card on React Native", () => {
  test("an email shows its whole sender; one that couldn't be read stands out", async () => {
    const sender = `Kari <${"k".repeat(100)}@example.com>`;
    const samples = [
      { id: "m1", title: "Roof offer", subtitle: sender, provenance: "provider_metadata" },
      { id: "m2", title: "x", provenance: "provider_metadata", unread: "message" },
    ] as ToolActionReview["samples"];
    mounted = await renderComponent(
      strip([item("a")], { overrides: { samples, selectionCount: undefined } }),
    );
    await flush();
    expect(text()).toContain(`Roof offer${sender}`);
    expect(text()).toContain("Couldn't read this emailIts ID is in Details.");
  });

  for (const detailsAvailable of [false, true]) {
    test(`only limit fields when Details is reachable (detailsAvailable: ${detailsAvailable})`, async () => {
      const sent: string[] = [];
      const long = "Email the owner after archiving. ".repeat(40).trim();
      const fields = [
        ...Array.from({ length: 6 }, (_, index) => ({
          path: `/tag${index}`,
          label: `Tag ${index}`,
          preview: `Value ${index}`,
          truncated: false,
        })),
        { path: "/key", label: "Key", preview: "private value", protected: true, truncated: false },
        { path: "/notify", label: "Notify", preview: long, truncated: false },
      ];
      mounted = await renderComponent(
        strip([item("a")], {
          overrides: { fields, detailsAvailable },
          onDecide: async (id, decision) => {
            sent.push(`${id}:${decision}`);
          },
        }),
      );
      await flush();
      expect(text()).not.toContain("private value");
      expect(text()).toContain("Value 5");
      if (detailsAvailable) {
        expect(button("Details")).toBeDefined();
        expect(text()).toMatch(/2\smore values/);
        expect(text()).not.toContain(long);
      } else {
        expect(button("Details")).toBeUndefined();
        expect(text()).not.toContain("more values");
        expect(text()).toContain("Hidden");
        await act(async () => button("Show all")!.click());
        expect(text()).toContain(long);
        expect(button("Show less")).toBeDefined();
      }
      await act(async () => button("Archive")!.click());
      expect(sent).toEqual(["a:approve"]);
    });
  }

  test("reads top to bottom: status, heading, records, consequence, values", async () => {
    mounted = await renderComponent(strip([item("a")]));
    await flush();
    const all = text();
    const order = [
      "Approval needed",
      "Archive 5 newsletters (a)",
      "Weekly digest",
      "Product news",
      "Release notes",
      "and 2 more",
      "They leave the inbox",
      "Folder",
      "Newsletters",
    ].map((part) => all.indexOf(part));
    for (const position of order) expect(position).toBeGreaterThanOrEqual(0);
    expect([...order].sort((left, right) => left - right)).toEqual(order);
    // No warning colour on the buttons: Approve keeps the host's own label.
    expect(button("Archive")).toBeDefined();
  });

  test("a request that can only be declined has a plain note, not a warning icon", async () => {
    const paths = (name: keyof typeof iconNodes) =>
      iconNodes[name].flatMap(([, attrs]) => ("d" in attrs ? [String(attrs.d)] : []));
    const draws = async (overrides: Partial<ToolActionReview>) => {
      drawnPaths.clear();
      mounted = await renderComponent(strip([item("a")], { overrides }));
      // Only what the loaded review draws.
      await flush();
      await mounted.unmount();
      mounted = null;
      return (name: keyof typeof iconNodes) => paths(name).every((path) => drawnPaths.has(path));
    };
    const consequence = "Nothing is sent or changed.";
    for (const consequenceKind of ["external", "irreversible"] as const) {
      const shows = await draws({ consequence, consequenceKind, availableActions: ["reject"] });
      expect(shows("info")).toBe(true);
      expect(shows("send")).toBe(false);
    }
    expect((await draws({ consequenceKind: "external" }))("send")).toBe(true);
  });

  test("Decline and Approve sit side by side, Approve on the trailing side", async () => {
    mounted = await renderComponent(strip([item("a")]));
    await flush();
    const labels = buttons().map((entry) => entry.textContent?.trim());
    expect(labels.indexOf("Decline")).toBeGreaterThanOrEqual(0);
    expect(labels.indexOf("Archive")).toBeGreaterThan(labels.indexOf("Decline"));
  });

  describe("a second way to approve", () => {
    const standing = (overrides: Partial<StandingApproval> = {}): StandingApproval => ({
      label: "Allow, and stop asking",
      description: "Later changes here run without asking.",
      offered: () => true,
      onApprove: async () => {},
      ...overrides,
    });

    test("shows only for the actions it is offered for, and only when they can be approved", async () => {
      mounted = await renderComponent(strip([item("a")], { standingApproval: standing() }));
      await flush();
      expect(button("Allow, and stop asking")).toBeDefined();
      expect(text()).toContain("Later changes here run without asking.");
      expect(button("Archive")).toBeDefined();
      for (const options of [
        { standingApproval: standing({ offered: () => false }) },
        { standingApproval: standing(), overrides: { availableActions: ["reject" as const] } },
        {},
      ]) {
        await mounted.unmount();
        mounted = await renderComponent(strip([item("a")], options));
        await flush();
        expect(button("Allow, and stop asking")).toBeUndefined();
        expect(button("Decline")).toBeDefined();
      }
    });

    test("a press approves through it once, and never through the ordinary Approve too", async () => {
      const calls: string[] = [];
      mounted = await renderComponent(
        strip([item("a")], {
          onDecide: async (id, decision) => void calls.push(`${id}:${decision}`),
          standingApproval: standing({
            onApprove: async (approval) => void calls.push(`${approval.id}:standing`),
          }),
        }),
      );
      await flush();
      await act(async () => button("Allow, and stop asking")!.click());
      await flush();
      expect(calls).toEqual(["a:standing"]);
      // Decided: nothing here can be pressed again until the host takes it away.
      expect(button("Allow, and stop asking")?.disabled ?? true).toBe(true);
      expect(button("Archive")?.disabled ?? true).toBe(true);
    });

    test("backing out keeps the action waiting", async () => {
      mounted = await renderComponent(
        strip([item("a")], { standingApproval: standing({ onApprove: async () => false }) }),
      );
      await flush();
      await act(async () => button("Allow, and stop asking")!.click());
      await flush();
      expect(button("Allow, and stop asking")).toBeDefined();
      expect(button("Archive")).toBeDefined();
    });

    test("a failure keeps the action waiting and says so", async () => {
      const onDecide = mock(async () => {});
      mounted = await renderComponent(
        strip([item("a")], {
          onDecide,
          standingApproval: standing({
            onApprove: async () => {
              throw new Error("offline");
            },
          }),
        }),
      );
      await flush();
      const before = text();
      await act(async () => button("Allow, and stop asking")!.click());
      await flush();
      expect(onDecide).not.toHaveBeenCalled();
      expect(text().length).toBeGreaterThan(before.length);
      expect(button("Decline")).toBeDefined();
    });
  });

  test("long text shows six lines with Show all, and opens whole", async () => {
    const long = "A sentence that keeps going on and on. ".repeat(12).trim();
    mounted = await renderComponent(strip([item("a")], { overrides: { consequence: long } }));
    await flush();
    const consequence = () =>
      [...mounted!.container.querySelectorAll("span:not([aria-hidden])")].find(
        (entry) => entry.textContent === long,
      )!;
    expect(consequence().getAttribute("data-lines")).toBe("6");
    await act(async () => button("Show all")!.click());
    expect(consequence().getAttribute("data-lines")).toBeNull();
    expect(button("Show less")).toBeDefined();
  });

  test("a value this app doesn't know shows under the label it came with", async () => {
    const fields = [
      { path: "/new/kind", label: "A new label", preview: "What the agent wrote", truncated: true },
    ];
    mounted = await renderComponent(strip([item("a")], { overrides: { fields, samples: [] } }));
    await flush();
    expect(text()).toContain("A new label");
    expect(text()).toContain("What the agent wrote");
    expect(button("Details")).toBeDefined();
  });

  test("short text is never clamped and offers no toggle", async () => {
    mounted = await renderComponent(strip([item("a")]));
    await flush();
    expect(button("Show all")).toBeUndefined();
  });

  test("several waiting read as one stack: N waiting, a pager, and the bulk decisions", async () => {
    mounted = await renderComponent(
      strip([item("a"), item("b"), item("c")], { overrides: { consequenceKind: undefined } }),
    );
    await flush();
    expect(text()).toMatch(/3\swaiting/u);
    expect(text()).toMatch(/1\sof\s3/u);
    // One card at a time.
    expect(text()).toContain("Archive 5 newsletters (a)");
    expect(text()).not.toContain("Archive 5 newsletters (b)");
    const previous = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Previous action"]',
    )!;
    const next = mounted.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Next action"]',
    )!;
    expect(previous.disabled).toBe(true);
    await act(async () => next.click());
    await flush();
    expect(text()).toMatch(/2\sof\s3/u);
    expect(text()).toContain("Archive 5 newsletters (b)");
    expect(button("Approve all 3")).toBeDefined();
    expect(button("Decline all")).toBeDefined();
  });

  test("Approve all hides itself while any waiting action can't be undone or reaches outside", async () => {
    for (const kind of ["irreversible", "external"] as const) {
      mounted = await renderComponent(
        createElement(ApprovalStrip, {
          approvals: [item("a"), item("b"), item("c")],
          loadReview: async (approval: PendingApproval) =>
            review(approval.id, { consequenceKind: approval.id === "b" ? kind : undefined }),
          onDecide: async () => {},
        }),
      );
      await flush();
      expect(buttons().some((entry) => entry.textContent?.startsWith("Approve all"))).toBe(false);
      expect(button("Decline all")).toBeDefined();
      await mounted.unmount();
      mounted = null;
    }
  });

  test("the host can turn off Approve all; Decline all stays", async () => {
    mounted = await renderComponent(
      strip([item("a"), item("b")], {
        allowApproveAll: false,
        overrides: { consequenceKind: undefined },
      }),
    );
    await flush();
    expect(buttons().some((entry) => entry.textContent?.startsWith("Approve all"))).toBe(false);
    expect(button("Decline all")).toBeDefined();
  });

  // A held press runs whatever its button does when the finger lifts, and ends
  // when its button goes: another request must never keep the same button.
  test("another question or other arguments on the same call draw new buttons", async () => {
    const asks = (round: number): PendingApproval => ({
      ...item("a"),
      elicitation: {
        server: "Example mail",
        round,
        requests: [
          {
            id: "confirm",
            message: `Archive batch ${round}?`,
            requestedSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    mounted = await renderComponent(strip([asks(1)]));
    await flush();
    const pressed = button("Allow")!;
    // The same question told again keeps its button, and a press on it.
    await mounted.rerender(strip([asks(1)]));
    expect(button("Allow")).toBe(pressed);
    await mounted.rerender(strip([asks(2)]));
    await flush();
    expect(button("Allow")).toBeDefined();
    expect(pressed.isConnected).toBe(false);

    await mounted.rerender(strip([item("a")]));
    await flush();
    const decline = button("Decline")!;
    await mounted.rerender(strip([{ ...item("a"), arguments: { query: "label:invoices" } }]));
    await flush();
    expect(button("Decline")).toBeDefined();
    expect(decline.isConnected).toBe(false);
  });

  test("Decline keeps its button, and a press on it, while the review loads in", async () => {
    let settle: (value: ToolActionReview) => void = () => {};
    const loading = new Promise<ToolActionReview>((resolve) => (settle = resolve));
    mounted = await renderComponent(
      createElement(ApprovalStrip, {
        approvals: [item("a")],
        loadReview: () => loading,
        onDecide: async () => {},
      }),
    );
    const decline = button("Decline")!;
    await act(async () => settle(review("a")));
    await flush();
    expect(button("Archive")!.disabled).toBe(false);
    expect(button("Decline")).toBe(decline);
  });

  test("Approve all and Decline all are new buttons once they decide other actions", async () => {
    // One loader throughout, so nothing is read again in between.
    const loadReview = async (approval: PendingApproval) =>
      review(approval.id, { consequenceKind: undefined });
    const waiting = (...ids: string[]) =>
      createElement(ApprovalStrip, {
        approvals: ids.map(item),
        loadReview,
        onDecide: async () => {},
      });
    mounted = await renderComponent(waiting("a", "b", "c"));
    await flush();
    const all = () => buttons().filter((entry) => / all\b/u.test(entry.textContent ?? ""));
    const pressed = all();
    expect(pressed.length).toBe(2);
    await mounted.rerender(waiting("b", "c"));
    await flush();
    expect(all().length).toBe(2);
    for (const entry of pressed) expect(entry.isConnected).toBe(false);
  });

  test("a bulk run skips an action that changed after Approve all was pressed", async () => {
    const sent: string[] = [];
    let release: (() => void) | null = null;
    const onDecide = (id: string, decision: "approve" | "reject") => {
      sent.push(`${id}:${decision}`);
      return id === "a"
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : Promise.resolve();
    };
    const options = { overrides: { consequenceKind: undefined }, onDecide };
    mounted = await renderComponent(strip([item("a"), item("b"), item("c")], options));
    await flush();
    await act(async () => button("Approve all 3")!.click());
    expect(sent).toEqual(["a:approve"]);
    // B now acts on something else; nobody has seen that.
    const changed = { ...item("b"), arguments: { query: "label:receipts" } } as PendingApproval;
    await mounted.rerender(strip([item("a"), changed, item("c")], options));
    await act(async () => release!());
    await flush();
    expect(sent).toEqual(["a:approve", "c:approve"]);
  });

  test("an approval the person chose not to give after all leaves its card as it was", async () => {
    const sent: string[] = [];
    let gives = false;
    const options = {
      overrides: { consequenceKind: undefined },
      onDecide: async (id: string, decision: "approve" | "reject") => {
        sent.push(`${id}:${decision}`);
        return gives ? undefined : (false as const);
      },
    };
    mounted = await renderComponent(strip([item("a"), item("b"), item("c")], options));
    await flush();
    await act(async () => button("Approve all 3")!.click());
    await flush();
    // Asked once, not once for each of them.
    expect(sent).toEqual(["a:approve"]);
    expect(button("Approve all 3")).toBeDefined();
    await mounted.rerender(strip([item("a")], options));
    await act(async () => button("Archive")!.click());
    await flush();
    expect(button("Try again")).toBeUndefined();
    expect(button("Archive")!.disabled).toBe(false);
    gives = true;
    await act(async () => button("Archive")!.click());
    await flush();
    expect(sent).toEqual(["a:approve", "a:approve", "a:approve"]);
    expect(button("Archive")).toBeUndefined();
  });

  test("a bulk run starts no new decision once the strip has gone", async () => {
    const sent: string[] = [];
    let release: (() => void) | null = null;
    mounted = await renderComponent(
      strip([item("a"), item("b"), item("c")], {
        overrides: { consequenceKind: undefined },
        onDecide: (id, decision) => {
          sent.push(`${id}:${decision}`);
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      }),
    );
    await flush();
    await act(async () => button("Decline all")!.click());
    expect(sent).toEqual(["a:reject"]);
    await mounted.unmount();
    mounted = null;
    // The request already sent may finish; nothing more is sent.
    await act(async () => release!());
    await flush();
    expect(sent).toEqual(["a:reject"]);
  });

  test("a decided card leaves at once and the next waiting action takes its place", async () => {
    const decided: string[] = [];
    mounted = await renderComponent(
      strip([item("a"), item("b")], {
        onDecide: async (id, decision) => {
          decided.push(`${id}:${decision}`);
        },
      }),
    );
    await flush();
    await act(async () => button("Archive")!.click());
    await flush();
    expect(decided).toEqual(["a:approve"]);
    expect(text()).toContain("Archive 5 newsletters (b)");
    expect(button("Archive")?.disabled).toBe(false);
  });

  test("approving shows a spinner in the button; a failed send offers the same decision again", async () => {
    const sent: string[] = [];
    let gate: { resolve: () => void; reject: (error: unknown) => void } | null = null;
    mounted = await renderComponent(
      strip([item("a")], {
        onDecide: (id, decision) => {
          sent.push(`${id}:${decision}`);
          return new Promise<void>((resolve, reject) => {
            gate = { resolve, reject };
          });
        },
      }),
    );
    await flush();
    await act(async () => button("Archive")!.click());
    const approving = button("Archive")!;
    expect(approving.getAttribute("aria-busy")).toBe("true");
    expect(approving.querySelector("[data-spinner]")).not.toBeNull();
    await act(async () => {
      gate!.reject(new Error("The network is offline"));
    });
    await flush();
    const alert = mounted.container.querySelector('[data-role="alert"]');
    expect(alert?.textContent).toContain("Couldn't approve: The network is offline");
    await act(async () => button("Try again")!.click());
    expect(sent).toEqual(["a:approve", "a:approve"]);
    await act(async () => {
      gate!.resolve();
    });
    await flush();
    expect(mounted.container.querySelector('[data-role="alert"]')).toBeNull();
  });

  test("an update's Details show what changes, not the raw values sent", async () => {
    const instructions = (last: string) =>
      [...Array.from({ length: 11 }, (_, index) => `Rule ${index + 1}.`), last].join("\n");
    mounted = await renderComponent(
      strip([{ ...item("a"), arguments: { instructions: instructions("Rule 12, reworded.") } }], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [
            { key: "memory", label: "Memory", format: "value", before: "On", after: "Off" },
            {
              key: "instructions",
              label: "Instructions",
              format: "text",
              before: instructions("Rule 12."),
              after: instructions("Rule 12, reworded."),
            },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    const all = text();
    expect(all).toContain("Memory");
    expect(all).toContain("On → Off");
    expect(all).toContain("Rule 12, reworded.");
    expect(all).toContain("+1");
    expect(all).toContain("−1");
    // Unchanged lines fold; the raw arguments aren't dumped.
    expect(all).not.toContain("Rule 3.");
    expect(all).not.toContain('"instructions"');
    const fold = buttons().find((entry) => /unchanged line/.test(entry.textContent ?? ""));
    expect(fold?.textContent).toMatch(/^Show\s9\sunchanged\slines$/u);
    await act(async () => fold!.click());
    expect(text()).toContain("Rule 3.");
  });

  test("a large change draws one page of rows, with the rest one tap away", async () => {
    const after = Array.from({ length: 450 }, (_, index) => `row ${index + 1}.`).join("\n");
    mounted = await renderComponent(
      strip([{ ...item("a"), arguments: { instructions: after } }], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [
            { key: "instructions", label: "Instructions", format: "text", before: "", after },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    expect(text()).toContain("+450");
    expect(text()).toContain("row 400.");
    expect(text()).not.toContain("row 401.");
    const more = buttons().find((entry) => /^Show more/u.test(entry.textContent ?? ""));
    expect(more?.textContent).toBe("Show more · 50\u00a0lines left");
    await act(async () => more!.click());
    expect(text()).toContain("row 450.");
    expect(buttons().some((entry) => /^Show more/u.test(entry.textContent ?? ""))).toBe(false);
  });

  test("new content with the same number of lines starts over at its first page", async () => {
    const rows = (prefix: string) =>
      Array.from({ length: 450 }, (_, index) => `${prefix} ${index + 1}.`).join("\n");
    const options = (after: string) => ({
      overrides: {
        title: "Update agent Reviewer",
        changes: [{ key: "notes", label: "Notes", format: "text" as const, before: "", after }],
      },
    });
    mounted = await renderComponent(strip([item("a")], options(rows("first"))));
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    const more = () => buttons().find((entry) => /^Show more/u.test(entry.textContent ?? ""));
    await act(async () => more()!.click());
    expect(text()).toContain("first 450.");
    await mounted.rerender(strip([item("a")], options(rows("second"))));
    await flush();
    expect(text()).toContain("second 400.");
    expect(text()).not.toContain("second 401.");
    expect(more()).toBeDefined();
  });

  test("several diffs share one page, and an opened fold keeps the change in view", async () => {
    const big = Array.from({ length: 450 }, (_, index) => `row ${index + 1}.`).join("\n");
    const same = Array.from({ length: 900 }, (_, index) => `same ${index}.`);
    const before = [...same, "Last rule."].join("\n");
    const after = [...same, "Last rule, reworded."].join("\n");
    mounted = await renderComponent(
      strip([{ ...item("a"), arguments: { instructions: after } }], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [
            { key: "notes", label: "Notes", format: "text", before: "", after: big },
            { key: "instructions", label: "Instructions", format: "text", before, after },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    // The first diff takes the page; the second shows its title and counts.
    expect(text()).toContain("Instructions");
    expect(text()).not.toContain("Last rule, reworded.");
    await act(async () => button("Show changes")!.click());
    expect(text()).toContain("Last rule, reworded.");
    const fold = buttons().find((entry) =>
      /^Show\s400\sof\s898\sunchanged\slines$/u.test(entry.textContent ?? ""),
    );
    await act(async () => fold!.click());
    expect(text()).toContain("same 399.");
    expect(text()).not.toContain("same 400.");
    expect(text()).toContain("Last rule, reworded.");
    await act(async () => button("Hide unchanged lines")!.click());
    expect(text()).not.toContain("same 399.");
    expect(text()).toContain("Last rule, reworded.");
  });

  test("an update that also sets other fields says so, warns when stale, and keeps the values sent one tap away", async () => {
    mounted = await renderComponent(
      strip([{ ...item("a"), arguments: { memory: false, schedule: "daily" } }], {
        overrides: {
          title: "Update agent Reviewer",
          changedSinceRequested: true,
          otherFields: ["Schedule"],
          changes: [
            { key: "memory", label: "Memory", format: "value", before: "On", after: "Off" },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    expect(text()).toContain("Changed since this was requested");
    expect(text()).toContain("Also sets Schedule");
    // Open while some fields show only as sent.
    expect(text()).toContain('"schedule"');
    await act(async () => button("Hide the values sent")!.click());
    expect(text()).not.toContain('"schedule"');
    expect(text()).toContain("On → Off");
    await act(async () => button("Show the values sent")!.click());
    expect(text()).toContain('"schedule"');
  });

  test("added and removed lines, blank ones included, say so to a screen reader", async () => {
    mounted = await renderComponent(
      strip([{ ...item("a"), arguments: { instructions: "One.\n\nTwo, reworded." } }], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [
            {
              key: "instructions",
              label: "Instructions",
              format: "text",
              before: "One.\nTwo.",
              after: "One.\n\nTwo, reworded.",
            },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    const labels = [...mounted!.container.querySelectorAll("[aria-label]")].map((each) =>
      each.getAttribute("aria-label"),
    );
    expect(labels).toContain("Removed: Two.");
    expect(labels).toContain("Added: Two, reworded.");
    // A blank line that's part of what saves is a row and is counted.
    expect(labels).toContain("Added: blank line");
    expect(text()).toContain("+2");
    expect(text()).toContain("−1");
    // Unchanged lines carry no change label.
    expect(labels.some((label) => label?.endsWith("One."))).toBe(false);
  });

  test("a small edit in a later file isn't shown as a rewrite once the shared alignment is spent", async () => {
    const before = Array.from({ length: 1_500 }, (_, row) => `row ${row}.`);
    const after = [
      "row 0, edited.",
      ...before.slice(1, 750),
      ...before.slice(751, -1),
      "row 1499, edited.",
    ];
    mounted = await renderComponent(
      strip([item("a")], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [1, 2, 3, 4].map((file) => ({
            key: `file-${file}`,
            label: `File ${file}`,
            format: "text" as const,
            before: before.join("\n"),
            after: after.join("\n"),
          })),
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    // Three are compared up front; the fourth waits, with no guessed counts.
    expect(text().match(/\+2−3/gu)?.length).toBe(3);
    expect(text()).not.toContain("+1499");
    await act(async () => button("Show changes")!.click());
    expect(text().match(/\+2−3/gu)?.length).toBe(4);
    expect(text()).not.toContain("Too large");
  });

  test("a change too large to compare line by line says so, and is built when opened", async () => {
    const many = (tag: string) =>
      Array.from({ length: 2_001 }, (_, row) => `${tag} ${row}.`).join("\n");
    mounted = await renderComponent(
      strip([item("a")], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [
            {
              key: "notes",
              label: "Notes",
              format: "text",
              before: many("old"),
              after: many("new"),
            },
          ],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    expect(text()).toContain("Too large to compare line by line");
    expect(text()).toContain("+2001−2001");
    expect(text()).not.toContain("old 0.");
    await act(async () => button("Show changes")!.click());
    expect(text()).toContain("old 0.");
    expect(text()).toContain("+2001−2001");
  });

  test("a large deleted text shows its counts and builds its lines only when opened", async () => {
    const before = Array.from({ length: 100_001 }, (_, row) => `row ${row}.`).join("\n");
    mounted = await renderComponent(
      strip([item("a")], {
        overrides: {
          title: "Update agent Reviewer",
          changes: [{ key: "notes", label: "Notes", format: "text", before, after: "" }],
        },
      }),
    );
    await flush();
    await act(async () => button("Details")!.click());
    await flush();
    expect(text()).toContain("−100001");
    expect(text()).not.toContain("Too large");
    expect(text()).not.toContain("row 0.");
    await act(async () => button("Show changes")!.click());
    expect(text()).toContain("row 0.");
  });
});

const COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
const NEEDS_GMAIL = {
  connectionId: "conn-1",
  providerDomain: "gmailmcp.googleapis.com",
  scopes: [COMPOSE],
};

describe("approving an action whose account lacks access", () => {
  /** A strip whose provider page answers when the test says so. */
  function asking(approvals: PendingApproval[] = [item("a")]) {
    const asked: { scopes: readonly string[]; signal: AbortSignal }[] = [];
    const decided: string[] = [];
    const answers: { allow: () => void; refuse: (message: string) => void }[] = [];
    const element = (waiting = approvals) =>
      createElement(ApprovalStrip, {
        approvals: waiting,
        loadReview: async (approval: PendingApproval) =>
          review(approval.id, {
            title: `Send email (${approval.id})`,
            approveLabel: "Send email",
            accessNeeded: NEEDS_GMAIL,
          }),
        onAllowAccess: (access, _approval, signal) => {
          asked.push({ scopes: access.scopes, signal });
          return new Promise<boolean>((resolve, reject) =>
            answers.push({
              allow: () => resolve(true),
              refuse: (message) => reject(new Error(message)),
            }),
          );
        },
        onDecide: async (id, decision) => {
          decided.push(`${id}:${decision}`);
        },
      });
    return { asked, decided, answers, element };
  }

  test("one press asks the provider, and the approval goes through once it is allowed", async () => {
    const h = asking();
    mounted = await renderComponent(h.element());
    await flush();
    expect(text()).toContain(
      "Google will ask you to allow Opengeni to write and send email from your Gmail (one time).",
    );
    await act(async () => {
      const send = button("Send email")!;
      send.click();
      send.click();
    });
    expect(h.asked.map((each) => each.scopes)).toEqual([[COMPOSE]]);
    expect(h.decided).toEqual([]);
    // Short enough for the half-width button; the full line is read aloud.
    expect(button("Waiting…")!.getAttribute("aria-busy")).toBe("true");
    expect(button("Waiting…")!.getAttribute("aria-label")).toBe("Waiting for Google…");
    await act(async () => h.answers[0]!.allow());
    expect(h.decided).toEqual(["a:approve"]);
  });

  test("the card says what one press does, where the host knows", async () => {
    const line =
      "Google will ask you to allow Opengeni to write and send email from your Gmail (one time).";
    const h = asking();
    mounted = await renderComponent(h.element());
    await flush();
    expect(text()).not.toContain("as soon as you allow it");
    await mounted.unmount();
    mounted = await renderComponent(cloneElement(h.element(), { accessAllowedIn: "here" }));
    await flush();
    expect(text()).toContain(`${line} The action goes ahead as soon as you allow it.`);
  });

  test("a refused consent says so, approves nothing, and can be tried again", async () => {
    const h = asking();
    mounted = await renderComponent(h.element());
    await flush();
    await act(async () => button("Send email")!.click());
    await act(async () => h.answers[0]!.refuse("Google didn't give Opengeni the access."));
    expect(h.decided).toEqual([]);
    expect(text()).toContain("Google didn't give Opengeni the access.");
    expect(text()).not.toContain("Couldn't send");
    await act(async () => button("Try again")!.click());
    await act(async () => h.answers[1]!.allow());
    expect(h.decided).toEqual(["a:approve"]);
  });

  test("Decline ends the wait for the provider and declines", async () => {
    const h = asking();
    mounted = await renderComponent(h.element());
    await flush();
    await act(async () => button("Send email")!.click());
    await act(async () => button("Decline")!.click());
    expect(h.asked[0]!.signal.aborted).toBe(true);
    // The provider's late answer changes nothing.
    await act(async () => h.answers[0]!.allow());
    expect(h.decided).toEqual(["a:reject"]);
  });

  test("an action decided elsewhere stops its wait", async () => {
    const h = asking([item("a"), item("b")]);
    mounted = await renderComponent(h.element());
    await flush();
    await act(async () => button("Send email")!.click());
    await mounted.rerender(h.element([item("b")]));
    expect(h.asked[0]!.signal.aborted).toBe(true);
    await act(async () => h.answers[0]!.allow());
    expect(h.decided).toEqual([]);
  });

  test("one consent covers the other waiting actions on the same account", async () => {
    const h = asking([item("a"), item("b")]);
    mounted = await renderComponent(h.element());
    await flush();
    await act(async () => button("Send email")!.click());
    await act(async () => h.answers[0]!.allow());
    await mounted.rerender(h.element([item("b")]));
    await flush();
    expect(text()).not.toContain("Google will ask you");
    await act(async () => button("Send email")!.click());
    expect(h.asked).toHaveLength(1);
    expect(h.decided).toEqual(["a:approve", "b:approve"]);
  });
});

describe("approving from the phone's inbox", () => {
  const entry = {
    id: "entry-1",
    kind: "approval",
    title: "Send email",
    body: "",
    sessionId: "session-1",
    workspaceId: "workspace-1",
    sourceKey: "approval-1",
    needsYou: true,
    unread: false,
    snoozedUntil: null,
    createdAt: "2026-11-17T10:00:00.000Z",
    updatedAt: "2026-11-17T10:00:00.000Z",
  };
  const plain = (label = "") => label.replaceAll("\u00a0", " ");
  /** What a screen reader offers on the row, by label. */
  const spokenActions = () => spokenRow!.accessibilityActions!.map(({ label }) => plain(label));
  /** Chooses one as iOS does: the first whose label matches, or the label itself. */
  async function speak(label: string) {
    const { accessibilityActions, onAccessibilityAction } = spokenRow!;
    const actionName =
      accessibilityActions!.find((each) => plain(each.label) === label)?.name ?? label;
    await act(async () => onAccessibilityAction!({ nativeEvent: { actionName } }));
    await flush();
  }
  /** The inbox with one approval, whose review `read` answers. */
  async function inboxWith(
    read: (id: string) => ToolActionReview | Promise<ToolActionReview>,
    {
      client: overrides,
      item: changes,
      ...props
    }: { scrollOffset?: unknown; client?: object; item?: object } = {},
  ) {
    const { NativeInboxList } = await import("../src/timeline/inbox");
    const seen = {
      decisions: [] as unknown[],
      notices: [] as string[],
      opened: [] as string[],
      reads: 0,
    };
    const client = {
      getToolActionReview: async (_workspaceId: string, _sessionId: string, id: string) => {
        seen.reads += 1;
        return read(id);
      },
      sendApprovalDecision: async (_workspaceId: string, _sessionId: string, input: unknown) => {
        seen.decisions.push(input);
      },
      updateInboxItem: async () => undefined,
      ...overrides,
    };
    const element = () =>
      createElement(NativeInboxList, {
        client: client as never,
        inbox: {
          data: { items: [{ ...entry, ...changes }] },
          loading: false,
          error: null,
          refresh: async () => undefined,
          patch: () => undefined,
        } as never,
        onNotice: (notice: string) => seen.notices.push(notice),
        onOpenSession: (opened: { id: string }) => seen.opened.push(opened.id),
        ...props,
      } as never);
    mounted = await renderComponent(element());
    await flush();
    return { seen, refresh: () => mounted!.rerender(element()) };
  }
  async function press(label: string) {
    await act(async () => button(label)!.click());
    await flush();
  }
  async function approveWith(accessNeeded: typeof NEEDS_GMAIL | undefined) {
    const { seen } = await inboxWith((id) => review(id, { accessNeeded }));
    await press("Approve");
    return seen;
  }

  test("an account without the access opens the chat and keeps the approval", async () => {
    const seen = await approveWith(NEEDS_GMAIL);
    expect(seen.decisions).toEqual([]);
    expect(seen.opened).toEqual(["entry-1"]);
    expect(seen.notices).toEqual([
      "Gmail hasn't given Opengeni access for this yet; you'll be asked to allow it.",
    ]);
  });

  test("an email the person already changed is sent from its chat, not from the inbox", async () => {
    mounted = await renderComponent(
      createElement(ApprovalStrip, {
        approvals: [item("approval-1")],
        loadReview: async (approval: PendingApproval) =>
          review(approval.id, {
            actionDigest: "digest",
            toolName: "send_message",
            editable: {
              kind: "email",
              to: ["anna@example.com"],
              cc: [],
              bcc: [],
              subject: [],
              body: [{ text: "Hi" }],
            },
          }),
        onDecide: async () => undefined,
        onApproveEdited: async () => undefined,
      }),
    );
    await flush();
    await act(async () => button("Edit")!.click());
    await act(async () => typedFields.get("og-review-edit-body")!.onChangeText("Hi Anna"));
    await flush();
    await mounted.unmount();
    const { seen } = await inboxWith((id) =>
      review(id, {
        toolName: "send_message",
        fields: [
          { path: "/$email/to", label: "To", preview: "anna@example.com", truncated: false },
        ] as never,
      }),
    );
    // The review holds the agent's version, so the row doesn't show it as what would be sent.
    expect(text()).toContain(
      "You changed this email. Open the chat to read and send your version.",
    );
    expect(text()).not.toContain("anna@example.com");
    expect(button("Approve")).toBeUndefined();
    await press("Open session");
    expect(seen.decisions).toEqual([]);
    expect(seen.opened).toEqual(["entry-1"]);
    // The same for a screen reader, also when it asks for what the row no longer offers.
    expect(spokenActions()).toEqual(["Deny", "Open session", "Snooze", "Remove from inbox"]);
    await speak("Open session");
    await speak("Approve");
    await speak("approve");
    expect(seen.decisions).toEqual([]);
    expect(seen.opened).toEqual(["entry-1", "entry-1"]);
    const { settleToolReviewDraft } = await import("@opengeni/react/approval-review-model");
    settleToolReviewDraft("approval-1");
  });

  test("an account with the access is approved in place", async () => {
    const seen = await approveWith(undefined);
    expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision: "approve" }]);
    expect(seen.opened).toEqual([]);
  });

  const field = (key: string, label: string, preview: string, truncated = false) => ({
    path: `/$email/${key}`,
    key,
    label,
    preview,
    truncated,
  });
  const email = (fields: unknown[], overrides: Partial<ToolActionReview> = {}) =>
    review("approval-1", {
      toolName: "send_email",
      title: "Send email",
      fields: fields as never,
      ...overrides,
    });
  const argument = (key: string, label: string, preview: string) => ({
    ...field(key, label, preview),
    path: `/${key}`,
  });
  const toKari = [
    field("to", "To", "Kari <kari@example.com>"),
    field("subject", "Subject", "Lunch on Friday"),
  ];
  const shown = () => text().replaceAll("\u00a0", " ");
  const event = (key: string, label: string, preview: string) => ({
    ...field(key, label, preview),
    path: `/$event/${key}`,
  });

  test("an email says who gets it and its subject before Approve", async () => {
    const { seen } = await inboxWith(() =>
      email([
        toKari[0],
        field("cc", "Cc", "board@example.com"),
        field("bcc", "Bcc", "archive@example.com"),
        field("replyTo", "Reply-To", "ir@example.com"),
        toKari[1],
      ]),
    );
    const facts =
      "ToKari <kari@example.com>Ccboard@example.comBccarchive@example.com" +
      "Reply-Toir@example.comSubjectLunch on Friday";
    expect(shown()).toContain(facts);
    expect(shown().indexOf(facts)).toBeLessThan(shown().indexOf("Approve"));
    // VoiceOver hears them with the row.
    const spoken = buttons().map((node) => node.getAttribute("aria-label") ?? "");
    expect(spoken.some((label) => label.includes("To: Kari <kari@example.com>, Cc:"))).toBe(true);
    expect(button("Open session")).toBeUndefined();
    await press("Approve");
    expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision: "approve" }]);
  });

  const link = (label: string) =>
    [...mounted!.container.querySelectorAll<HTMLElement>('[data-role="link"]')].find(
      (each) => each.textContent === label,
    );

  test("a row that leaves the message out says so and leads to it", async () => {
    const { seen } = await inboxWith(() =>
      email([...toKari, field("textBody", "Message", "The offer comes tomorrow.")]),
    );
    expect(button("Approve")).toBeDefined();
    const spoken = buttons().map((node) => node.getAttribute("aria-label") ?? "");
    expect(spoken.some((label) => label.includes("Read the message in the chat"))).toBe(true);
    await act(async () => link("Read the message in the chat")!.click());
    expect(seen.opened).toEqual(["entry-1"]);
    expect(seen.decisions).toEqual([]);
  });

  test("the row says what the card warns of, and that it changes more than it shows", async () => {
    const { seen } = await inboxWith((id) =>
      review(id, { toolName: "trash_messages", consequence: "They can't be brought back." }),
    );
    expect(text()).toContain("They can't be brought back.");
    await act(async () => link("See what it changes in the chat")!.click());
    expect(seen.opened).toEqual(["entry-1"]);
  });

  test("a long recipient list says exactly how many more there are and shows them all", async () => {
    const everyone = Array.from({ length: 12 }, (_, index) => `person${index + 1}@example.com`);
    const { seen } = await inboxWith(() =>
      email([field("to", "To", everyone.join(", ")), toKari[1]]),
    );
    const more = () => buttons().find((node) => node.getAttribute("aria-expanded") !== null)!;
    expect(shown()).toContain(`To${everyone.slice(0, 3).join(", ")}and 9 more`);
    expect(shown()).not.toContain(everyone[3]!);
    // VoiceOver hears everyone with the row.
    const spoken = buttons().map((node) => node.getAttribute("aria-label") ?? "");
    expect(spoken.some((label) => label.includes(everyone.join(", ")))).toBe(true);
    await act(async () => more().click());
    expect(shown()).toContain(`To${everyone.join(", ")}Show less`);
    // Expanding never opens the row behind it.
    expect(seen.opened).toEqual([]);
  });

  for (const [name, read, note] of [
    [
      "the details can't be read",
      () => Promise.reject(Object.assign(new Error("Unavailable"), { status: 503 })),
      "Couldn't load these details.",
    ],
    [
      "the recipients are unknown",
      () => email([], { toolName: "me_messages_message_send" }),
      "Couldn't load the recipients.",
    ],
    [
      "a reply may go to an email thread",
      () =>
        email([argument("conversation_id", "Conversation ID", "CAF1@mail.example.com")], {
          toolName: "reply_to_message",
        }),
      "Couldn't load the recipients.",
    ],
    [
      "a send's name is one word",
      () => email([argument("body", "Body", "Hi")], { toolName: "sendemail" }),
      "Couldn't load the recipients.",
    ],
    [
      "the recipient list was cut",
      () => email([field("to", "To", "a@example.com, b@example.com, c@exam", true), toKari[1]]),
      "Some recipients aren't shown here.",
    ],
    [
      "the event couldn't be loaded",
      () =>
        email(
          [
            { path: "/$target/0", label: "Calendar", preview: "Team", truncated: false },
            { path: "/$unread/0", label: "Event", preview: "Couldn't be loaded", truncated: false },
          ],
          { toolName: "delete_event" },
        ),
      "Couldn't load: Event.",
    ],
    [
      "a change emails guests it doesn't name",
      () =>
        email(
          [
            event("event", "Event", "Planning · Tue 5 Jan 2027, 10:00–11:00"),
            event("title", "Title", "New title"),
            event("sendUpdates", "Email to guests", "Yes, to every guest"),
          ],
          { toolName: "update_event" },
        ),
      "Couldn't load the recipients.",
    ],
  ] as const)
    test(`opening the chat replaces Approve when ${name}`, async () => {
      const { seen } = await inboxWith(read);
      expect(shown()).toContain(note);
      expect(button("Approve")).toBeUndefined();
      expect(spokenActions()).toEqual(["Deny", "Open session", "Snooze", "Remove from inbox"]);
      await press("Open session");
      expect(seen.opened).toEqual(["entry-1"]);
      expect(seen.decisions).toEqual([]);
      await press("Deny");
      expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision: "reject" }]);
    });

  test("a calendar event names its guests before Approve", async () => {
    await inboxWith(() =>
      email(
        [
          event("title", "Event", "Planning"),
          event("when", "When", "Tue 5 Jan 2027, 10:00–11:00"),
          event("guests", "Guests", "a@example.com, b@example.com"),
          event("sendUpdates", "Email to guests", "Yes, to every guest"),
        ],
        { toolName: "delete_event" },
      ),
    );
    expect(shown()).toContain("Guestsa@example.com, b@example.com");
    expect(button("Approve")!.disabled).toBe(false);
  });

  test("a host whose client can't read details still approves in place", async () => {
    const { seen } = await inboxWith(() => email([]), {
      client: { getToolActionReview: undefined },
    });
    await press("Approve");
    expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision: "approve" }]);
  });

  // The row is one element to a screen reader, so its buttons can't be reached there.
  test("a screen reader denies or approves from the row", async () => {
    for (const [label, decision] of [
      ["Deny", "reject"],
      ["Approve", "approve"],
    ] as const) {
      const { seen } = await inboxWith(() => email(toKari));
      expect(spokenActions()).toEqual(["Deny", "Approve", "Snooze", "Remove from inbox"]);
      await speak(label);
      expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision }]);
      expect(seen.opened).toEqual([]);
      await mounted!.unmount();
    }
  });

  test("a screen reader shows and hides the rest of a long recipient list", async () => {
    const everyone = Array.from({ length: 12 }, (_, index) => `person${index + 1}@example.com`);
    await inboxWith(() => email([field("to", "To", everyone.join(", ")), toKari[1]]));
    expect(spokenActions().slice(0, 3)).toEqual(["Deny", "Approve", "To: and 9 more"]);
    await speak("To: and 9 more");
    expect(shown()).toContain(`To${everyone.join(", ")}Show less`);
    await speak("To: show less");
    expect(shown()).toContain("and 9 more");
  });

  test("a screen reader answers a question from the row, never with the row's own action", async () => {
    const answers: unknown[] = [];
    await inboxWith(() => email([]), {
      item: {
        kind: "question",
        title: "Remind you later?",
        choices: [
          { id: "yes", label: "Yes" },
          { id: "later", label: "Snooze" },
        ],
      },
      client: {
        updateInboxItem: async () => answers.push("row"),
        getHumanInputRequest: async () => ({
          id: "approval-1",
          status: "pending",
          version: 1,
          questions: [
            {
              id: "q",
              kind: "single_select",
              options: [
                { id: "yes", label: "Yes" },
                { id: "later", label: "Snooze" },
              ],
            },
          ],
        }),
        submitHumanInputResponse: async (...input: unknown[]) => answers.push(input.at(-1)),
      },
    });
    // "Snooze" is offered once, for the answer: iOS picks an action by its label.
    expect(spokenActions()).toEqual(["Yes", "Snooze", "Remove from inbox"]);
    await speak("Snooze");
    expect(JSON.stringify(answers)).toContain("later");
    expect(answers).not.toContain("row");
  });

  test("Approve waits for the details, Deny doesn't", async () => {
    const waiting = Promise.withResolvers<ToolActionReview>();
    const { seen } = await inboxWith(() => waiting.promise);
    expect(button("Approve")!.disabled).toBe(true);
    expect(button("Deny")!.disabled).toBe(false);
    expect(spokenActions()).not.toContain("Approve");
    await speak("approve");
    expect(seen.decisions).toEqual([]);
    await act(async () => waiting.resolve(email(toKari)));
    await flush();
    expect(button("Approve")!.disabled).toBe(false);
    expect(spokenActions()).toContain("Approve");
    await press("Deny");
    expect(seen.decisions).toEqual([{ approvalId: "approval-1", decision: "reject" }]);
  });

  test("details are read when the row nears the screen, and once", async () => {
    const { Animated } = await import("react-native");
    const scrollOffset = new Animated.Value(0);
    measuredTop = 3_000;
    try {
      const { seen, refresh } = await inboxWith(() => email(toKari), { scrollOffset });
      expect(seen.reads).toBe(0);
      expect(button("Approve")!.disabled).toBe(true);
      measuredTop = 900;
      await act(async () => scrollOffset.setValue(2_100));
      await flush();
      expect(seen.reads).toBe(1);
      expect(shown()).toContain("Kari <kari@example.com>");
      await refresh();
      await act(async () => scrollOffset.setValue(2_200));
      await flush();
      expect(seen.reads).toBe(1);
    } finally {
      measuredTop = 0;
    }
  });
});

test("the chat's card shows an event's times as dates in the event's own zone", async () => {
  const fields = [
    { path: "/start", key: "start", label: "Start", preview: "2027-01-05T10:00", truncated: false },
    { path: "/end", key: "end", label: "End", preview: "2027-01-05T11:00", truncated: false },
    {
      path: "/timeZone",
      key: "timeZone",
      label: "Time zone",
      preview: "Europe/Oslo",
      truncated: false,
    },
  ];
  mounted = await renderComponent(
    strip([item("a")], { overrides: { toolName: "create_event", fields: fields as never } }),
  );
  await flush();
  const shown = text().replaceAll("\u00a0", " ");
  expect(shown).toContain("5 Jan 2027, 10:00");
  expect(shown).not.toContain("2027-01-05T10:00");
});

test("the chat's card shows a calendar event's rows as the server worded them", async () => {
  const fields = [
    ["event", "Event", "Planning · Tue 5 Jan 2027, 10:00–11:00"],
    ["when", "When", "Wed 6 Jan 2027, 09:00–10:00"],
    ["addAttendees", "Add guests", "c@example.com"],
    ["sendUpdates", "Email to guests", "Yes, to every guest"],
  ].map(([key, label, preview]) => ({
    path: `/$event/${key}`,
    key,
    label,
    preview,
    truncated: false,
  }));
  mounted = await renderComponent(
    strip([item("a")], { overrides: { toolName: "update_event", fields: fields as never } }),
  );
  await flush();
  const shown = text().replaceAll("\u00a0", " ");
  for (const { label, preview } of fields) expect(shown).toContain(`${label}${preview}`);
});

describe("editing an email before approving it on React Native", () => {
  const email: Partial<ToolActionReview> = {
    actionDigest: "digest",
    title: "Send an email",
    toolName: "send_message",
    accountLabel: "me@example.com",
    selectionCount: undefined,
    samples: [],
    approveLabel: "Send email",
    fields: [
      { path: "/$email/to", key: "to", label: "To", preview: "anna@example.com", truncated: false },
      {
        path: "/$email/textBody",
        key: "textBody",
        label: "Message",
        preview: "Hi",
        truncated: false,
      },
    ],
    editable: {
      kind: "email",
      to: ["anna@example.com"],
      cc: [],
      bcc: [],
      subject: [],
      body: [{ text: "Hi" }],
    },
  };
  const press = async (label: string) => {
    await act(async () => button(label)!.click());
    await flush();
  };
  const type = async (field: string, value: string) => {
    await act(async () => typedFields.get(`og-review-edit-${field}`)!.onChangeText(value));
    await flush();
  };
  const show = async (
    id: string,
    send: (edits: ToolReviewEdits) => Promise<void>,
    edits = true,
  ) => {
    mounted = await renderComponent(
      createElement(ApprovalStrip, {
        approvals: [item(id)],
        loadReview: async (approval: PendingApproval) => review(approval.id, email),
        onDecide: async () => {
          throw new Error("the agent's version was sent");
        },
        ...(edits
          ? {
              onApproveEdited: async (_id: string, version: ToolReviewEdits) => await send(version),
            }
          : {}),
      }),
    );
    await flush();
  };

  test("sends exactly the person's version, also after a failure", async () => {
    const sent: ToolReviewEdits[] = [];
    let fail = true;
    await show("edit-1", async (edits) => {
      if (fail) throw new Error("offline");
      sent.push(edits);
    });
    await press("Edit");
    await type("body", "Hi Anna");
    await press("Send email");
    expect(text()).toContain("offline");
    expect(typedFields.get("og-review-edit-body")!.value).toBe("Hi Anna");
    await type("body", "Hi Anna,\nBo");
    fail = false;
    await press("Try again");
    expect(sent).toEqual([
      { actionDigest: "digest", fields: { body: [{ text: "Hi Anna,\nBo" }] } },
    ]);
  });

  test("a version that wasn't sent because another was approved first says so, and shows that one", async () => {
    const copied: string[] = [];
    let decided = false;
    const shown = (waiting: PendingApproval[]) =>
      createElement(ApprovalStrip, {
        approvals: waiting,
        unsentEditsScope: "chat",
        onCopy: (copy: string) => void copied.push(copy),
        loadReview: async (approval: PendingApproval) =>
          review(
            approval.id,
            decided
              ? {
                  ...email,
                  status: "completed",
                  edited: true,
                  editable: undefined,
                  availableActions: [],
                  fields: [{ ...email.fields![1]!, preview: "From my laptop" }],
                }
              : email,
          ),
        onDecide: async () => {
          throw new Error("the agent's version was sent");
        },
        onApproveEdited: async () => {
          decided = true;
          throw new OpenGeniApiError(409, "This action was already decided");
        },
      });
    mounted = await renderComponent(shown([item("edit-first")]));
    await flush();
    await press("Edit");
    await type("body", "Hi Anna");
    await press("Send email");
    await mounted.rerender(shown([]));
    await flush();
    expect(text()).toContain("Your version of this email wasn't sent");
    expect(text()).toContain("From my laptop");
    expect(text()).not.toContain("Hi Anna");
    // That one is decided: there is nothing left to approve or decline.
    expect(text()).not.toContain("decline");
    await press("Copy my version");
    expect(copied).toEqual(["Hi Anna"]);
    expect(button("Copied")).toBeDefined();
    await press("Dismiss");
    expect(text()).toBe("");
  });

  test("an address that isn't one stops the send and says so", async () => {
    const sent: ToolReviewEdits[] = [];
    await show("edit-2", async (edits) => void sent.push(edits));
    await press("Edit");
    await type("to", "anna");
    await press("Send email");
    expect(sent).toEqual([]);
    expect(text()).toContain("“anna” isn't an email address.");
  });

  test("editing opens and closes at the start of the email, with the room given to the text", async () => {
    await show("edit-4", async () => undefined);
    scrolledTo.length = 0;
    expect(button("Details")).toBeDefined();
    await press("Edit");
    expect(scrolledTo).toEqual([0]);
    expect(button("Details")).toBeUndefined();
    await type("body", "Hi Anna");
    expect(scrolledTo).toEqual([0]);
    await press("Done");
    expect(scrolledTo).toEqual([0, 0]);
    expect(button("Details")).toBeDefined();
  });

  test("the line being typed is scrolled to only when it doesn't show", () => {
    // The card shows 200 points of the email, scrolled 100 down.
    const shown = { offset: 100, frame: 200 };
    expect(offsetShowingLine({ top: 150, bottom: 170, ...shown })).toBeNull();
    // The keyboard came up over it: it ends just above the buttons.
    expect(offsetShowingLine({ top: 390, bottom: 410, ...shown })).toBe(218);
    // Scrolled away above, then typed in again.
    expect(offsetShowingLine({ top: 40, bottom: 60, ...shown })).toBe(32);
    expect(offsetShowingLine({ top: 4, bottom: 24, ...shown })).toBe(0);
    // Nothing is laid out yet.
    expect(offsetShowingLine({ top: 390, bottom: 410, offset: 0, frame: 0 })).toBeNull();
  });

  test("a host that can't send edits offers no Edit", async () => {
    await show("edit-3", async () => undefined, false);
    expect(button("Edit")).toBeUndefined();
    expect(button("Send email")).toBeDefined();
  });
});
