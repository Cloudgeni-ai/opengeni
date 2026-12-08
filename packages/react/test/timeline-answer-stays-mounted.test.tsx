import { expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { act } from "react";
import { MessageTimeline } from "../src";
import { flush, registerDom, renderComponent } from "./render-hook";

registerDom();

// While a turn runs, its work row trails the prose; once it settles, the row
// leads the answer. Moving the answer's DOM to get there reloads any frame in
// it (a moved iframe gets a new window) and drops a visual's state, so the
// answer must stay where it is and only the work row may change place.

let sequence = 0;
const START = Date.now() - 60_000;
function event(type: string, payload: unknown, turnId: string | null = "turn-1"): SessionEvent {
  sequence += 1;
  return {
    id: `stay-evt-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(START + sequence * 5_000).toISOString(),
    turnId,
  };
}

const ANSWER = "Here is the comparison you asked for.";
// The visual renders as a plain frame, as the app's chat would render it.
const renderInteractiveBlock = (block: { kind: "html" | "site"; content: string }) => (
  <iframe sandbox="allow-scripts" title="Visual" srcDoc={block.content} />
);
const VISUAL = "```opengeni-html\n<button>Tick a row</button>\n```";

type Shape = { name: string; work: () => SessionEvent[] };
const shapes: Shape[] = [
  { name: "text only", work: () => [] },
  {
    name: "tools, then the answer",
    work: () => [
      event("agent.toolCall.created", { id: "call-1", name: "web_search", arguments: {} }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
    ],
  },
  {
    name: "narration and tools, then the answer",
    work: () => [
      event("agent.message.delta", { text: "Let me look.", messageId: "note" }),
      event("agent.message.completed", { text: "Let me look.", messageId: "note" }),
      event("agent.toolCall.created", { id: "call-1", name: "web_search", arguments: {} }),
      event("agent.toolCall.output", { id: "call-1", output: "ok" }),
    ],
  },
  {
    name: "reasoning, then the answer",
    work: () => [event("agent.reasoning.delta", { text: "The person wants a table." })],
  },
];

function turnEvents(shape: Shape) {
  sequence = 0;
  const live = [
    event("user.message", { text: "compare them" }, null),
    event("turn.started", {}),
    ...shape.work(),
    event("agent.message.delta", { text: `${ANSWER}\n\n${VISUAL}`, messageId: "answer" }),
    event("agent.message.completed", { text: `${ANSWER}\n\n${VISUAL}`, messageId: "answer" }),
  ];
  const settled = [
    ...live,
    event("turn.completed", { output: `${ANSWER}\n\n${VISUAL}` }),
    event("session.status.changed", { status: "idle" }, null),
  ];
  return { live, settled };
}

/** Render the live turn, run `before`, settle it, and report what was detached. */
async function settle(
  shape: Shape,
  rolling: boolean,
  check: (view: { container: HTMLElement }, detached: (node: Node | null) => boolean) => void,
  before?: (container: HTMLElement) => void,
) {
  const { live, settled } = turnEvents(shape);
  const timeline = (events: SessionEvent[]) => (
    <MessageTimeline
      events={events}
      renderInteractiveBlock={renderInteractiveBlock}
      turnSummary={rolling ? { rolling: true } : undefined}
    />
  );
  const view = await renderComponent(timeline(live));
  try {
    await flush(50);
    const answer = [...view.container.querySelectorAll("p")].find(
      (node) => node.textContent === ANSWER,
    );
    expect(answer).toBeDefined();
    const row = answer!.closest("[data-og-group-key]")!;
    expect(row).not.toBeNull();
    // A browser gives a re-inserted iframe a new window and reloads it.
    const frame = row.querySelector("iframe");
    expect(frame).not.toBeNull();
    // Focus and selection reach the timeline as events; let React settle them.
    if (before) {
      await act(async () => before(view.container));
      await flush(50);
    }

    const removed: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) removed.push(...record.removedNodes);
    });
    observer.observe(view.container, { childList: true, subtree: true });
    await view.rerender(timeline(settled));
    await flush(50);
    for (const record of observer.takeRecords()) removed.push(...record.removedNodes);
    observer.disconnect();
    const detached = (node: Node | null) =>
      !!node && removed.some((gone) => gone === node || gone.contains(node));

    if (!before) {
      // Never detached, not even to be re-inserted at its new index.
      expect(detached(row)).toBe(false);
      expect(detached(frame)).toBe(false);
      expect(row.querySelector("iframe")).toBe(frame);
    }
    check(view, detached);
  } finally {
    await view.unmount();
  }
}

const workStatus = (container: HTMLElement) =>
  container.querySelector<HTMLElement>("[data-og-exchange-status]");

for (const shape of shapes) {
  test(`the answer keeps its DOM node when its turn settles: ${shape.name}`, async () => {
    await settle(shape, true, ({ container }) => {
      // The settled order still reads work first, then the answer.
      const status = workStatus(container);
      expect(status?.getAttribute("data-og-exchange-status")).toBe("worked");
      const answer = [...container.querySelectorAll("p")].find((p) => p.textContent === ANSWER)!;
      expect(status!.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(
        0,
      );
    });
  });

  test(`without rolling turns, the answer keeps its DOM node: ${shape.name}`, async () => {
    await settle(shape, false, () => {});
  });
}

test("a work row holding the reader's focus keeps its node and the focus", async () => {
  let trigger: HTMLElement | null = null;
  await settle(
    shapes[1]!,
    true,
    ({ container }, detached) => {
      expect(detached(trigger)).toBe(false);
      expect(workStatus(container)).toBe(trigger);
      expect(document.activeElement).toBe(trigger);
    },
    (container) => {
      trigger = workStatus(container);
      trigger!.focus();
      expect(document.activeElement).toBe(trigger);
    },
  );
});

test("a mouse focus left on the work header does not hold the answer back", async () => {
  let trigger: HTMLElement | null = null;
  await settle(
    shapes[1]!,
    true,
    ({ container }, detached) => {
      const answer = [...container.querySelectorAll("p")].find((p) => p.textContent === ANSWER)!;
      expect(detached(answer.closest("[data-og-group-key]"))).toBe(false);
      expect(detached(trigger)).toBe(true);
    },
    (container) => {
      trigger = workStatus(container);
      trigger!.focus();
      // A browser doesn't match :focus-visible after a mouse click on a button.
      const matches = trigger!.matches.bind(trigger!);
      trigger!.matches = ((selector: string) =>
        selector === ":focus-visible" ? false : matches(selector)) as typeof matches;
    },
  );
});

test("a work row holding the reader's selection keeps its node", async () => {
  let row: Element | null = null;
  await settle(
    shapes[1]!,
    true,
    (_view, detached) => {
      expect(detached(row)).toBe(false);
      expect(row!.isConnected).toBe(true);
    },
    (container) => {
      row = workStatus(container)!.closest("[data-og-group-key]");
      const range = document.createRange();
      range.selectNodeContents(workStatus(container)!);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    },
  );
  document.getSelection()!.removeAllRanges();
});

test("a work row mounted at its new place keeps that node through the following events", async () => {
  const { live, settled } = turnEvents(shapes[0]!);
  const timeline = (events: SessionEvent[]) => (
    <MessageTimeline
      events={events}
      renderInteractiveBlock={renderInteractiveBlock}
      turnSummary={{ rolling: true }}
    />
  );
  const view = await renderComponent(timeline(live));
  try {
    await flush(50);
    // The turn ends, then the session goes idle, then the person writes again.
    await view.rerender(timeline(settled.slice(0, -1)));
    await flush(50);
    const row = workStatus(view.container)!.closest("[data-og-group-key]")!;
    for (const events of [settled, [...settled, event("user.message", { text: "thanks" }, null)]]) {
      await view.rerender(timeline(events));
      await flush(50);
      expect(workStatus(view.container)!.closest("[data-og-group-key]")).toBe(row);
    }
  } finally {
    await view.unmount();
  }
});
