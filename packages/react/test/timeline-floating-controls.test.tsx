/* ----------------------------------------------------------------------------
   Phone web (11 Dec 2026): "Back to your message" sat centred at the top of
   the conversation and "Jump to latest" centred at the bottom, while the
   goal and Activity chips took a row above the composer. With
   `floatingControls` both buttons stack at the right edge (↑ above ↓) over
   the conversation's bottom edge, and the list keeps constant room at its end
   so the last row scrolls clear of the floating chips. Off by default.
   -------------------------------------------------------------------------- */
import { afterEach, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { act, useCallback } from "react";
import { createOpenGeniText } from "../src/messages/runtime";
import { buildTimeline } from "../src/timeline/projection";
import { flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom();
const { MessageTimeline } = await import("../src");
const {
  FLOATING_CONTROLS_MIN_VIEWPORT_PX,
  PHONE_TOUCH_QUERY,
  useHeldWhile,
  usePhoneTouchLayout,
  useShorterThan,
} = await import("../src/lib/phone-touch");
const t = createOpenGeniText();

let sequence = 0;
const START = Date.now() - 60_000;
function event(type: string, payload: unknown, turnId: string | null): SessionEvent {
  sequence += 1;
  return {
    id: `floating-${sequence}`,
    workspaceId: "ws-1",
    sessionId: "session-1",
    sequence,
    type,
    payload,
    occurredAt: new Date(START + sequence * 1_000).toISOString(),
    turnId,
  };
}
function history() {
  sequence = 0;
  return buildTimeline(t, [
    event("user.message", { text: "Status of the first run?" }, null),
    event("turn.started", {}, "turn-1"),
    event("agent.message.delta", { text: "It finished.", messageId: "a1" }, "turn-1"),
    event("turn.completed", {}, "turn-1"),
    event("user.message", { text: "What's left before we can land it?" }, null),
    event("turn.started", {}, "turn-2"),
    event("agent.message.delta", { text: "One review.", messageId: "a2" }, "turn-2"),
    event("turn.completed", {}, "turn-2"),
  ]);
}

function box(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 390,
    width: 390,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Scroll back up, with the latest question above the view: both buttons apply. */
async function readAboveTheTip(container: HTMLElement, height = 400) {
  const scroller = container.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
  Object.defineProperties(scroller, {
    clientHeight: { value: height },
    scrollHeight: { value: 2400 },
  });
  scroller.getBoundingClientRect = () => box(0, height);
  for (const prompt of container.querySelectorAll<HTMLElement>("[data-og-prompt]")) {
    prompt.getBoundingClientRect = () => box(-600, 40);
  }
  await act(async () => {
    scroller.scrollTop = 2000;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await act(async () => {
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    scroller.scrollTop = 900;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await flush(30);
  return scroller;
}

const nav = (container: HTMLElement, place: string) =>
  container.querySelector<HTMLElement>(`[data-og-timeline-nav="${place}"]`);

test("on a phone the jump buttons stack at the right edge, ↑ above ↓", async () => {
  const view = await renderComponent(
    <MessageTimeline items={history()} turnSummary={{ rolling: true }} floatingControls />,
  );
  try {
    await readAboveTheTip(view.container);
    const stack = nav(view.container, "stack")!;
    expect(stack).not.toBeNull();
    const up = stack.querySelector<HTMLElement>("[data-og-question-nav]");
    const down = stack.querySelector<HTMLElement>("[data-og-jump-to-latest]");
    expect(up).not.toBeNull();
    expect(down).not.toBeNull();
    expect(up!.compareDocumentPosition(down!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Neither keeps its old centred place.
    expect(nav(view.container, "top")!.querySelector("button")).toBeNull();
    expect(nav(view.container, "bottom")!.querySelector("button")).toBeNull();

    // Room for both, filled from the bottom: ↓ never moves when ↑ comes or
    // goes, and the empty room lets touches through to the conversation.
    const classes = stack.className.split(" ");
    for (const name of [
      "absolute",
      "right-3",
      "bottom-3",
      "h-19",
      "w-8",
      "flex-col",
      "justify-end",
      "gap-3",
      "pointer-events-none",
    ]) {
      expect(classes).toContain(name);
    }
    // 32px circles with a 6px invisible margin: 44px targets that don't
    // overlap across the 12px gap.
    for (const button of [up!, down!]) {
      expect(button.className).toContain("size-8");
      expect(button.className).toContain("pointer-coarse:before:-inset-1.5");
      expect(button.className).toContain("pointer-events-auto");
    }
  } finally {
    await view.unmount();
  }
});

test("on a phone the list keeps constant room at its end for the floating chips", async () => {
  const view = await renderComponent(
    <MessageTimeline items={history()} turnSummary={{ rolling: true }} floatingControls />,
  );
  try {
    const scroller = view.container.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
    const room = () => scroller.querySelector<HTMLElement>("[data-og-timeline-floating-room]");
    // The last thing in the scroller, so the true end includes it.
    expect(scroller.lastElementChild).toBe(room());
    expect(room()!.className.split(" ")).toContain("h-8");
    expect(room()!.getAttribute("aria-hidden")).toBe("true");
    // The same while reading back and at the tip: nothing jumps as the
    // controls come and go.
    await readAboveTheTip(view.container);
    expect(scroller.lastElementChild).toBe(room());
    expect(room()!.className.split(" ")).toContain("h-8");
  } finally {
    await view.unmount();
  }
});

test("off by default: the buttons keep their centred places and the list adds no room", async () => {
  const view = await renderComponent(
    <MessageTimeline items={history()} turnSummary={{ rolling: true }} />,
  );
  try {
    await readAboveTheTip(view.container);
    expect(nav(view.container, "stack")).toBeNull();
    expect(view.container.querySelector("[data-og-timeline-floating-room]")).toBeNull();
    expect(nav(view.container, "top")!.querySelector("[data-og-question-nav]")).not.toBeNull();
    expect(nav(view.container, "bottom")!.querySelector("[data-og-jump-to-latest]")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

test("in a timeline too short for the stack, ↑ hides and ↓ stays", async () => {
  const view = await renderComponent(
    <MessageTimeline items={history()} turnSummary={{ rolling: true }} floatingControls />,
  );
  try {
    // A landscape phone with the keyboard and a panel open.
    await readAboveTheTip(view.container, 120);
    const stack = nav(view.container, "stack")!;
    expect(stack.querySelector("[data-og-question-nav]")).toBeNull();
    expect(stack.querySelector("[data-og-jump-to-latest]")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

test("off a phone a short timeline keeps ↑, as before", async () => {
  const view = await renderComponent(
    <MessageTimeline items={history()} turnSummary={{ rolling: true }} />,
  );
  try {
    await readAboveTheTip(view.container, 120);
    expect(nav(view.container, "top")!.querySelector("[data-og-question-nav]")).not.toBeNull();
  } finally {
    await view.unmount();
  }
});

const originalMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = originalMatchMedia;
});

test("the phone layout follows a narrow touch screen, and only that", async () => {
  let matches = true;
  const listeners = new Set<() => void>();
  const queries: string[] = [];
  window.matchMedia = ((query: string) => {
    queries.push(query);
    return {
      get matches() {
        return matches;
      },
      media: query,
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    };
  }) as unknown as typeof window.matchMedia;
  expect(PHONE_TOUCH_QUERY).toBe(
    "(pointer: coarse) and (max-width: 639.98px), (pointer: coarse) and (max-height: 499.98px)",
  );
  const hook = await renderHook(() => usePhoneTouchLayout(), undefined);
  try {
    expect(hook.result.current).toBe(true);
    expect(new Set(queries)).toEqual(new Set([PHONE_TOUCH_QUERY]));
    matches = false;
    await act(async () => {
      for (const listener of listeners) listener();
    });
    expect(hook.result.current).toBe(false);
  } finally {
    await hook.unmount();
  }
  expect(listeners.size).toBe(0);
});

test("without media queries the desktop layout stays", async () => {
  window.matchMedia = undefined as unknown as typeof window.matchMedia;
  const hook = await renderHook(() => usePhoneTouchLayout(), undefined);
  try {
    expect(hook.result.current).toBe(false);
  } finally {
    await hook.unmount();
  }
});

test("a conversation too short for the floating controls is noticed as it resizes", async () => {
  const resizes: Array<() => void> = [];
  const RealResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    active = true;
    constructor(callback: ResizeObserverCallback) {
      resizes.push(() => {
        if (this.active) callback([], this as unknown as ResizeObserver);
      });
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.active = false;
    }
  } as unknown as typeof ResizeObserver;
  // Before layout: not short.
  let height = 0;
  function Probe(props: { enabled: boolean }) {
    const [ref, short] = useShorterThan(FLOATING_CONTROLS_MIN_VIEWPORT_PX, props.enabled);
    const attach = useCallback(
      (node: HTMLDivElement | null) => {
        if (node) Object.defineProperty(node, "clientHeight", { get: () => height });
        ref(node);
      },
      [ref],
    );
    return <div ref={attach} data-short={String(short)} />;
  }
  const short = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("[data-short]")!.dataset.short;
  const view = await renderComponent(<Probe enabled />);
  try {
    expect(FLOATING_CONTROLS_MIN_VIEWPORT_PX).toBe(160);
    expect(short(view.container)).toBe("false");
    height = 70;
    await act(async () => resizes.forEach((resize) => resize()));
    expect(short(view.container)).toBe("true");
    // The row the answer adds squeezes the conversation shut: still short,
    // so the chips don't float again and flip back and forth.
    height = 0;
    await act(async () => resizes.forEach((resize) => resize()));
    expect(short(view.container)).toBe("true");
    height = 400;
    await act(async () => resizes.forEach((resize) => resize()));
    expect(short(view.container)).toBe("false");
    height = 120;
    await act(async () => resizes.forEach((resize) => resize()));
    expect(short(view.container)).toBe("true");
    // Off a phone it is never short.
    height = 70;
    await view.rerender(<Probe enabled={false} />);
    await act(async () => resizes.forEach((resize) => resize()));
    expect(short(view.container)).toBe("false");
  } finally {
    await view.unmount();
    globalThis.ResizeObserver = RealResizeObserver;
  }
});

test("while a chip's panel is open the chips keep their place", async () => {
  const hook = await renderHook(
    (props: { value: boolean; hold: boolean }) => useHeldWhile(props.value, props.hold),
    { value: true, hold: false },
  );
  try {
    expect(hook.result.current).toBe(true);
    // The panel opens, and its own height makes the conversation short.
    await hook.rerender({ value: true, hold: true });
    await hook.rerender({ value: false, hold: true });
    expect(hook.result.current).toBe(true);
    // Closed: the current answer applies at once.
    await hook.rerender({ value: false, hold: false });
    expect(hook.result.current).toBe(false);
    // Opening again while short keeps the chips in the row.
    await hook.rerender({ value: true, hold: true });
    expect(hook.result.current).toBe(false);
    await hook.rerender({ value: true, hold: false });
    expect(hook.result.current).toBe(true);
  } finally {
    await hook.unmount();
  }
});
