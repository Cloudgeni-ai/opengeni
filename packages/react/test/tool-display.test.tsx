// Tool result display blocks in the conversation: where they sit relative to
// the turn's work and its answer, how the calm (readable) view and the
// settled-turn fold treat them, how a host's component, fallback link or
// refusal is drawn, and how a component starts a turn with its own context.
import { describe, expect, test } from "bun:test";
import type { SendMessageInput, SessionEvent } from "@opengeni/sdk";
import { TOOL_RESULT_DISPLAY_META_KEY } from "@opengeni/contracts/tool-result-display";
import { buildTimeline, groupTimeline } from "../src/timeline/projection";
import type { TimelineGroup, TimelineItem, ToolDisplayItem } from "../src/timeline/types";
import { createOpenGeniText } from "../src/messages/runtime";
import { MessageTimeline } from "../src/components/message-timeline";
import { ToolDisplayRow } from "../src/components/tool-display-row";
import {
  ToolDisplayProvider,
  resolveToolDisplay,
  withDrawableToolDisplays,
  type ToolDisplayComponentProps,
  type ToolDisplaySend,
} from "../src/tool-display-model";
import { useComposer } from "../src/hooks/use-composer";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom();

const t = createOpenGeniText();

function at(sequence: number, type: SessionEvent["type"], payload: unknown, turnId: string | null) {
  return {
    id: `evt-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type,
    payload,
    occurredAt: new Date(1_750_000_000_000 + sequence * 1000).toISOString(),
    clientEventId: null,
    turnId,
  } satisfies SessionEvent;
}

const weather = {
  component: "weather-card",
  props: { city: "Oslo", celsius: 4 },
  fallback: { label: "Weather in Oslo", url: "https://example.com/weather/oslo" },
};
const orders = {
  component: "order-list",
  props: { orders: [{ id: "A-1", total: 12 }] },
};

function toolCall(sequence: number, callId: string, name: string, display: unknown) {
  const output = {
    content: [{ type: "text", text: `Showed ${name}.` }],
    _meta: { [TOOL_RESULT_DISPLAY_META_KEY]: display },
  };
  return [
    at(sequence, "agent.toolCall.created", { id: callId, name, arguments: {} }, "T1"),
    at(sequence + 1, "agent.toolCall.output", { id: callId, output }, "T1"),
    at(sequence + 2, "agent.toolCall.display", { id: callId, display }, "T1"),
  ];
}

const turn = [
  at(
    1,
    "user.message",
    { text: "Weather and my orders?", routing: "accepted_for_execution" },
    null,
  ),
  at(2, "turn.started", { turnId: "T1" }, "T1"),
  ...toolCall(3, "call-weather", "show_weather", weather),
  ...toolCall(6, "call-orders", "list_orders", orders),
  at(9, "agent.message.completed", { text: "Here they are." }, "T1"),
  at(10, "turn.completed", { turnId: "T1" }, "T1"),
];

function shape(groups: TimelineGroup[]): string[] {
  return groups.map((group) => {
    if (group.kind === "item") {
      return group.item.kind === "tool-display" ? `display:${group.item.callId}` : group.item.kind;
    }
    if (group.kind === "turn") return "turn-fold";
    return group.work ? "work" : group.kind;
  });
}

function displaysIn(groups: TimelineGroup[]): string[] {
  return groups.flatMap((group): string[] => {
    if (group.kind === "item") {
      return group.item.kind === "tool-display" ? [group.item.callId] : [];
    }
    if (group.kind === "turn") return displaysIn(group.groups);
    if (group.kind === "activity") {
      return (group.work?.details ?? []).flatMap((detail) =>
        detail.kind === "item" && detail.item.kind === "tool-display" ? [detail.item.callId] : [],
      );
    }
    return [];
  });
}

describe("where a tool result display sits", () => {
  test("calm view: after the turn's work row, before the answer, in call order", () => {
    const groups = groupTimeline(t, buildTimeline(t, turn), { readableTurns: true });
    expect(shape(groups)).toEqual([
      "user-message",
      "work",
      "display:call-weather",
      "display:call-orders",
      "agent-message",
    ]);
    // Never folded into the work row's details.
    const work = groups.find((group) => group.kind === "activity");
    expect(displaysIn(work ? [work] : [])).toEqual([]);
  });

  test("classic view: after the settled turn's fold, before the answer", () => {
    const groups = groupTimeline(t, buildTimeline(t, turn));
    const shown = shape(groups);
    const fold = shown.indexOf("turn-fold");
    expect(fold).toBeGreaterThan(-1);
    expect(shown.slice(fold + 1)).toEqual([
      "display:call-weather",
      "display:call-orders",
      "agent-message",
    ]);
    const foldGroup = groups[fold];
    expect(foldGroup?.kind === "turn" ? displaysIn(foldGroup.groups) : null).toEqual([]);
  });

  test("drawn as soon as the tool finishes, while the turn still runs", () => {
    const running = turn.slice(0, 6);
    const groups = groupTimeline(t, buildTimeline(t, running), { readableTurns: true });
    expect(shape(groups)).toEqual(["user-message", "work", "display:call-weather"]);
  });

  test("a conversation-first read without the turn's steps still shows them", () => {
    const conversation = turn.filter(
      (event) => event.type !== "agent.toolCall.created" && event.type !== "agent.toolCall.output",
    );
    const handle = { load: () => {}, retain: () => () => {} };
    const timeline = buildTimeline(t, conversation, {
      turnSteps: new Map([["T1", { state: "idle", ...handle }]]),
    });
    const groups = groupTimeline(t, timeline, { readableTurns: true });
    expect(shape(groups)).toEqual([
      "user-message",
      "work",
      "display:call-weather",
      "display:call-orders",
      "agent-message",
    ]);
  });

  test("one display per call: a recovered turn's repeat is ignored", () => {
    const repeated = [
      ...turn.slice(0, 9),
      at(20, "agent.toolCall.display", { id: "call-orders", display: weather }, "T1"),
      ...turn.slice(9),
    ];
    const items = buildTimeline(t, repeated).filter(
      (item): item is ToolDisplayItem => item.kind === "tool-display",
    );
    expect(items.map((item) => [item.callId, item.display?.component])).toEqual([
      ["call-weather", "weather-card"],
      ["call-orders", "order-list"],
    ]);
  });

  test("a host without components gets the timeline it had before", () => {
    const plain = turn.filter((event) => event.type !== "agent.toolCall.display");
    const before = buildTimeline(t, plain);
    expect(withDrawableToolDisplays(before, undefined)).toBe(before);
    expect(withDrawableToolDisplays(before, { "weather-card": () => null })).toBe(before);
    const withBlocks = buildTimeline(t, turn);
    const filtered = withDrawableToolDisplays(withBlocks, undefined);
    expect(filtered.map((item) => item.kind)).toEqual(before.map((item) => item.kind));
  });
});

function displayItem(partial: Partial<ToolDisplayItem>): ToolDisplayItem {
  return {
    kind: "tool-display",
    id: "evt-display",
    turnId: "T1",
    callId: "call-weather",
    occurredAt: new Date(1_750_000_000_000).toISOString(),
    ...partial,
  };
}

describe("how a display is drawn", () => {
  test("resolution: component, fallback link, or nothing", () => {
    const Card = () => null;
    expect(resolveToolDisplay(displayItem({ display: weather }), null)).toBeNull();
    expect(
      resolveToolDisplay(displayItem({ display: weather }), { "weather-card": Card }),
    ).toMatchObject({ kind: "component", Component: Card });
    expect(resolveToolDisplay(displayItem({ display: weather }), { other: Card })).toEqual({
      kind: "link",
      fallback: weather.fallback,
    });
    expect(resolveToolDisplay(displayItem({ display: orders }), { other: Card })).toBeNull();
    // An inherited key is never a component.
    expect(
      resolveToolDisplay(displayItem({ display: { ...orders, component: "toString" } }), {}),
    ).toBeNull();
  });

  test("the host component gets the props, the call and a send", async () => {
    const seen: ToolDisplayComponentProps[] = [];
    const sends: Array<[string, unknown]> = [];
    const send: ToolDisplaySend = async (text, options) => {
      sends.push([text, options]);
      return true;
    };
    function WeatherCard(props: ToolDisplayComponentProps) {
      seen.push(props);
      return (
        <button
          type="button"
          onClick={() => void props.send?.("Pick Oslo", { modelContext: "picked: Oslo" })}
        >
          {String(props.props.city)}
        </button>
      );
    }
    const view = await renderComponent(
      <ToolDisplayProvider components={{ "weather-card": WeatherCard }} send={send}>
        <ToolDisplayRow item={displayItem({ display: weather })} />
      </ToolDisplayProvider>,
    );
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

  test("read-only chats give the component no send", async () => {
    const seen: ToolDisplayComponentProps[] = [];
    const Card = (props: ToolDisplayComponentProps) => {
      seen.push(props);
      return null;
    };
    const view = await renderComponent(
      <ToolDisplayProvider components={{ "weather-card": Card }} send={async () => true} readOnly>
        <ToolDisplayRow item={displayItem({ display: weather })} />
      </ToolDisplayProvider>,
    );
    await view.unmount();
    expect(seen.at(-1)).toMatchObject({ readOnly: true, send: undefined });
  });

  test("an unregistered key draws the fallback as an ordinary link", async () => {
    const view = await renderComponent(
      <ToolDisplayProvider components={{ other: () => null }}>
        <ToolDisplayRow item={displayItem({ display: weather })} />
      </ToolDisplayProvider>,
    );
    try {
      const link = view.container.querySelector("a")!;
      expect(link.textContent).toBe("Weather in Oslo");
      expect(link.getAttribute("href")).toBe("https://example.com/weather/oslo");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    } finally {
      await view.unmount();
    }
  });

  test("a refused block says why, with its fallback link", async () => {
    const view = await renderComponent(
      <ToolDisplayProvider components={{ "weather-card": () => null }}>
        <ToolDisplayRow
          item={displayItem({
            refused: {
              reason: "props_too_large",
              component: "weather-card",
              fallback: weather.fallback,
              propsBytes: 40_000,
            },
          })}
        />
      </ToolDisplayProvider>,
    );
    try {
      expect(view.container.querySelector("a")?.textContent).toBe("Weather in Oslo");
      expect(view.container.querySelector("[role=note]")?.textContent).toContain("weather-card");
      expect(view.container.querySelector("[role=note]")?.textContent).toContain("32 KB");
    } finally {
      await view.unmount();
    }
  });

  test("a component that throws falls back instead of breaking the chat", async () => {
    const quiet = console.error;
    console.error = () => {};
    const Broken = () => {
      throw new Error("bad props");
    };
    try {
      const view = await renderComponent(
        <ToolDisplayProvider components={{ "weather-card": Broken }}>
          <ToolDisplayRow item={displayItem({ display: weather })} />
        </ToolDisplayProvider>,
      );
      expect(view.container.querySelector("a")?.textContent).toBe("Weather in Oslo");
      expect(view.container.querySelector("[role=note]")?.textContent).toContain("weather-card");
      await view.unmount();
    } finally {
      console.error = quiet;
    }
  });

  test("the message timeline draws cards in call order before the answer", async () => {
    const Card = ({ component, props }: ToolDisplayComponentProps) => (
      <div data-test-card={component}>{JSON.stringify(props)}</div>
    );
    const items: TimelineItem[] = buildTimeline(t, turn);
    const view = await renderComponent(
      <ToolDisplayProvider components={{ "weather-card": Card, "order-list": Card }}>
        <MessageTimeline items={items} />
      </ToolDisplayProvider>,
    );
    try {
      const cards = [...view.container.querySelectorAll("[data-test-card]")].map((node) =>
        node.getAttribute("data-test-card"),
      );
      expect(cards).toEqual(["weather-card", "order-list"]);
      const text = view.container.textContent ?? "";
      expect(text.indexOf("A-1")).toBeLessThan(text.indexOf("Here they are."));
    } finally {
      await view.unmount();
    }
  });

  test("without a provider the timeline draws no card", async () => {
    const view = await renderComponent(<MessageTimeline items={buildTimeline(t, turn)} />);
    try {
      expect(view.container.querySelector("[data-og-tool-display]")).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});

describe("send(text, { modelContext })", () => {
  test("applies to that message only and leaves the host's extras alone", async () => {
    const sent: SendMessageInput[] = [];
    const client = fakeClient({
      sendMessage: async (_workspaceId, _sessionId, input) => {
        if (typeof input !== "string") sent.push(input);
        return {
          id: crypto.randomUUID(),
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          sequence: sent.length,
          type: "user.message",
          payload: {},
          occurredAt: new Date().toISOString(),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
          sendExtras: { modelContext: "host context" },
        }),
      undefined,
    );
    try {
      await flush();
      await actRun(() => hook.result.current.setValue("my own draft"));
      expect(
        await actRun(() =>
          hook.result.current.send("Show order A-1", { modelContext: "picked: A-1" }),
        ),
      ).toBe(true);
      await flush(50);
      // The person's own draft is untouched by a message sent from a component.
      expect(hook.result.current.value).toBe("my own draft");
      expect(await actRun(() => hook.result.current.send("Thanks"))).toBe(true);
      await flush(50);
      expect(sent.map((input) => [input.text, input.modelContext])).toEqual([
        ["Show order A-1", "picked: A-1"],
        ["Thanks", "host context"],
      ]);
    } finally {
      await hook.unmount();
    }
  });
});
