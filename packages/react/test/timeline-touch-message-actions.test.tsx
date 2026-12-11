import { afterEach, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { act, useState } from "react";
import { createPortal } from "react-dom";
import { MessageTimeline } from "../src";
import { flush, registerDom, renderComponent } from "./render-hook";

registerDom();

// Phones have no hover, so a message's actions row (copy, rating, time) would
// sit under every message. On a touch screen only the latest reply keeps its
// row; a tap shows another message's row and a second tap hides it. A mouse
// still shows every row on hover, so nothing changes there.

const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

function pointer(kind: "coarse" | "fine") {
  window.matchMedia = ((query: string) => ({
    matches: query.includes(`pointer: ${kind}`),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

let sequence = 0;
const START = Date.now() - 60_000;
function event(type: string, payload: unknown, turnId: string | null): SessionEvent {
  sequence += 1;
  return {
    id: `touch-evt-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(START + sequence * 5_000).toISOString(),
    turnId,
  };
}

function exchange(turn: string, question: string, answer: string): SessionEvent[] {
  return [
    event("user.message", { text: question }, null),
    event("turn.started", {}, turn),
    event("agent.message.completed", { text: answer, messageId: `${turn}-answer` }, turn),
    event("turn.completed", { output: answer }, turn),
  ];
}

const EVENTS = (() => {
  sequence = 0;
  return [
    ...exchange("turn-1", "First question", "First answer"),
    ...exchange("turn-2", "Second question", "Latest answer"),
    event("session.status.changed", { status: "idle" }, null),
  ];
})();

/** The actions row under the message whose text is `text`. */
function footerOf(container: HTMLElement, text: string): HTMLElement {
  const body = [...container.querySelectorAll("p")].find((node) => node.textContent === text);
  expect(body).toBeDefined();
  const frame = body!.closest(".group\\/copy");
  expect(frame).not.toBeNull();
  return frame!.querySelector<HTMLElement>("[data-og-message-footer]")!;
}

const foldedOnTouch = (footer: HTMLElement) => footer.className.includes("pointer-coarse:sr-only");

test("on touch only the latest reply shows its actions; a tap shows another's, a second tap hides it", async () => {
  pointer("coarse");
  const view = await renderComponent(
    <MessageTimeline events={EVENTS} renderMessageActions={() => <button>Rate</button>} />,
  );
  try {
    await flush(50);
    expect(foldedOnTouch(footerOf(view.container, "Latest answer"))).toBe(false);
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(true);
    expect(foldedOnTouch(footerOf(view.container, "First question"))).toBe(true);
    expect(foldedOnTouch(footerOf(view.container, "Second question"))).toBe(true);
    // Folded out of sight, not out of reach: a keyboard or screen reader
    // still gets to an older reply's actions, and the row shows on focus.
    const folded = footerOf(view.container, "First answer");
    expect(folded.className).toContain("pointer-coarse:focus-within:not-sr-only");
    expect(folded.querySelector("button")!.tabIndex).toBe(0);

    const first = () =>
      [...view.container.querySelectorAll("p")].find(
        (node) => node.textContent === "First answer",
      )!;
    await act(async () => first().click());
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(false);
    // Its rating is one tap away now.
    expect(footerOf(view.container, "First answer").textContent).toContain("Rate");
    await act(async () => first().click());
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(true);

    // A tap on a control inside the message does its own thing only.
    await act(async () =>
      footerOf(view.container, "Latest answer").querySelector("button")!.click(),
    );
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(true);
  } finally {
    await view.unmount();
  }
});

test("with a mouse a click on a message changes nothing", async () => {
  pointer("fine");
  const view = await renderComponent(<MessageTimeline events={EVENTS} />);
  try {
    await flush(50);
    const before = footerOf(view.container, "First answer").className;
    await act(async () =>
      [...view.container.querySelectorAll("p")]
        .find((node) => node.textContent === "First answer")!
        .click(),
    );
    expect(footerOf(view.container, "First answer").className).toBe(before);
  } finally {
    await view.unmount();
  }
});

test("on touch a link or button inside an older reply does its own thing only", async () => {
  pointer("coarse");
  sequence = 100;
  const events = [
    ...exchange(
      "turn-a",
      "Where are the docs?",
      "See [the docs](https://example.com/docs) and `npm test`.",
    ),
    ...exchange("turn-b", "Thanks", "Latest answer"),
    event("session.status.changed", { status: "idle" }, null),
  ];
  const view = await renderComponent(<MessageTimeline events={events} />);
  try {
    await flush(50);
    const footer = () => footerOf(view.container, "See the docs and npm test.");
    expect(foldedOnTouch(footer())).toBe(true);
    const link = view.container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.com/docs"]',
    )!;
    link.addEventListener("click", (clickEvent) => clickEvent.preventDefault());
    await act(async () => link.click());
    expect(foldedOnTouch(footer())).toBe(true);
  } finally {
    await view.unmount();
  }
});

function RateWithDialog() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Rate</button>
      {open && createPortal(<div data-testid="feedback-dialog">Tell us more</div>, document.body)}
    </>
  );
}

test("on touch a tap inside a dialog opened from an older reply's row keeps the row shown", async () => {
  pointer("coarse");
  const view = await renderComponent(
    <MessageTimeline events={EVENTS} renderMessageActions={() => <RateWithDialog />} />,
  );
  try {
    await flush(50);
    const first = [...view.container.querySelectorAll("p")].find(
      (node) => node.textContent === "First answer",
    )!;
    await act(async () => first.click());
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(false);
    await act(async () =>
      [...footerOf(view.container, "First answer").querySelectorAll("button")]
        .find((button) => button.textContent === "Rate")!
        .click(),
    );
    const dialog = document.querySelector<HTMLElement>('[data-testid="feedback-dialog"]');
    expect(dialog).not.toBeNull();
    await act(async () => dialog!.click());
    expect(foldedOnTouch(footerOf(view.container, "First answer"))).toBe(false);
  } finally {
    await view.unmount();
  }
});

test("on touch a progress note mid-turn doesn't take the latest reply's row", async () => {
  pointer("coarse");
  sequence = 200;
  const events = [
    ...exchange("turn-p1", "First question", "Earlier answer"),
    event("user.message", { text: "Next question" }, null),
    event("turn.started", {}, "turn-p2"),
    event(
      "agent.message.completed",
      { text: "Checking the logs", messageId: "turn-p2-note", phase: "commentary" },
      "turn-p2",
    ),
  ];
  const view = await renderComponent(
    <MessageTimeline events={events} turnSummary={{ rolling: true }} />,
  );
  try {
    await flush(50);
    // The reply stays the latest one: a note arriving mid-turn must not fold
    // its row and move what the reader is looking at.
    expect(foldedOnTouch(footerOf(view.container, "Earlier answer"))).toBe(false);
  } finally {
    await view.unmount();
  }
});

test("on touch a finished turn that ends on a progress note keeps that note's row", async () => {
  pointer("coarse");
  sequence = 300;
  const events = [
    ...exchange("turn-w1", "First question", "Earlier answer"),
    event("user.message", { text: "Wait for the deploy" }, null),
    event("turn.started", {}, "turn-w2"),
    event(
      "agent.message.completed",
      { text: "Waiting for the deploy to finish", messageId: "turn-w2-note", phase: "commentary" },
      "turn-w2",
    ),
    event("turn.completed", {}, "turn-w2"),
    event("session.status.changed", { status: "idle" }, null),
  ];
  const view = await renderComponent(
    <MessageTimeline events={events} turnSummary={{ rolling: true }} />,
  );
  try {
    await flush(50);
    // A turn that yields to a wait has no final answer: its note is its reply.
    expect(foldedOnTouch(footerOf(view.container, "Waiting for the deploy to finish"))).toBe(false);
    expect(foldedOnTouch(footerOf(view.container, "Earlier answer"))).toBe(true);
  } finally {
    await view.unmount();
  }
});

test("on touch a live note doesn't take the row without rolling summaries, or when it shows an image", async () => {
  pointer("coarse");
  for (const [text, rolling] of [
    ["Checking the logs", false],
    ["Here is the chart so far ![chart](https://example.com/chart.png)", true],
  ] as const) {
    sequence = 400;
    const events = [
      ...exchange("turn-m1", "First question", "Earlier answer"),
      event("user.message", { text: "Next question" }, null),
      event("turn.started", {}, "turn-m2"),
      event(
        "agent.message.completed",
        { text, messageId: "turn-m2-note", phase: "commentary" },
        "turn-m2",
      ),
    ];
    const view = await renderComponent(
      <MessageTimeline events={events} turnSummary={{ rolling }} />,
    );
    try {
      await flush(50);
      expect(foldedOnTouch(footerOf(view.container, "Earlier answer"))).toBe(false);
    } finally {
      await view.unmount();
    }
  }
});
