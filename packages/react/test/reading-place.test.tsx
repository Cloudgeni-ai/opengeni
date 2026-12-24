// Leaving Settings reopens the chat where its reader was.
import { beforeEach, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { type ReactNode, createElement, useLayoutEffect, useState } from "react";
import type {
  TimelineReading,
  TimelineReadingPlace,
} from "../src/components/message-timeline/reading-place";
import { flush, registerDom, renderComponent, renderHook } from "./render-hook";

registerDom();
const { MessageTimeline } = await import("../src");
const { TimelineReadingPlaceContext } =
  await import("../src/components/message-timeline/reading-place");
const { RESTORED_HISTORY_WAIT_MS, keepReadingPlace, useRestoredHistory, useSessionReadingPlace } =
  await import("../src/app/lib/reading-place");

const place: TimelineReadingPlace = { key: "row", offset: -30, sequence: 5 };

async function openChat(
  sessionId: string,
  restoredSessionId?: string,
  reading: TimelineReading | null = null,
) {
  const view = await renderHook(useSessionReadingPlace, {
    sessionId,
    restoredSessionId,
    enabled: true,
  });
  view.result.current.reader.current = () => reading;
  return view;
}

beforeEach(() => keepReadingPlace(null));

test("the way back from Settings gets the reader's place, once", async () => {
  const chat = await openChat("s1", undefined, place);
  keepReadingPlace("s1");
  await chat.unmount();
  const back = await openChat("s1", "s1");
  expect(back.result.current.reading).toEqual(place);
  await back.unmount();
  const again = await openChat("s1", "s1");
  expect(again.result.current.reading).toBeNull();
  await again.unmount();
});

test("a chat opened any other way, or another chat, starts as always", async () => {
  for (const [sessionId, restored] of [
    ["s1", undefined],
    ["s2", "s2"],
  ] as const) {
    const chat = await openChat("s1", undefined, place);
    keepReadingPlace("s1");
    await chat.unmount();
    const opened = await openChat(sessionId, restored);
    expect(opened.result.current.reading).toBeNull();
    await opened.unmount();
  }
});

const window = (first: number, last: number) => ({
  events: Array.from({ length: last - first + 1 }, (_, index) => ({ sequence: first + index })),
  hasOlder: first > 1,
  hasNewer: last < 20,
});

test("a place in the loaded history needs no loading", async () => {
  const jumps: number[] = [];
  const view = await renderHook(useRestoredHistory, {
    place,
    current: window(3, 20),
    ready: true,
    jumpToSequence: async (sequence: number) => (jumps.push(sequence), true),
  });
  expect(view.result.current.restoring).toBe(false);
  expect(jumps).toEqual([]);
  await view.unmount();
});

test("an older place keeps the window that held it until its history is back", async () => {
  const jumps: number[] = [];
  let arrive!: (found: boolean) => void;
  const jumpToSequence = (sequence: number) => {
    jumps.push(sequence);
    return new Promise<boolean>((resolve) => (arrive = resolve));
  };
  const left = window(3, 8);
  const view = await renderHook(useRestoredHistory, {
    place,
    current: left,
    ready: false,
    jumpToSequence,
  });
  await view.rerender({ place, current: window(15, 20), ready: true, jumpToSequence });
  expect(view.result.current).toEqual({
    window: left,
    restoring: true,
    restore: place,
    givenUp: false,
  });
  expect(jumps).toEqual([5]);
  await view.rerender({ place, current: window(2, 9), ready: true, jumpToSequence });
  arrive(true);
  await flush();
  expect(view.result.current).toEqual({
    window: window(2, 9),
    restoring: false,
    restore: place,
    givenUp: false,
  });
  await view.unmount();
});

test("a place that can't be loaded lets the chat open", async () => {
  const view = await renderHook(useRestoredHistory, {
    place,
    current: window(15, 20),
    ready: true,
    jumpToSequence: async () => Promise.reject(new Error("offline")),
  });
  await flush();
  const opened = { window: window(15, 20), restoring: false, restore: null, givenUp: true };
  expect(view.result.current).toEqual(opened);
  await view.unmount();
});

test("a place whose history never arrives is given up, and the chat opens at the newest", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const view = await renderHook(useRestoredHistory, {
    place,
    current: window(15, 20),
    ready: true,
    jumpToSequence: (_sequence: number, options?: { signal?: AbortSignal }) => {
      signals.push(options?.signal);
      return new Promise<boolean>((resolve) =>
        options?.signal?.addEventListener("abort", () => resolve(false)),
      );
    },
  });
  await flush(RESTORED_HISTORY_WAIT_MS.empty - 500);
  expect(view.result.current.restoring).toBe(true);
  await flush(700);
  expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
  // Without a place to restore, history loaded later never pulls the reader to it.
  const opened = { window: window(15, 20), restoring: false, restore: null, givenUp: true };
  expect(view.result.current).toEqual(opened);
  await view.unmount();
});

test("a view that still shows the place waits longer for its history", async () => {
  let given: AbortSignal | undefined;
  const jumpToSequence = (_sequence: number, options?: { signal?: AbortSignal }) => {
    given = options?.signal;
    return new Promise<boolean>(() => undefined);
  };
  const left = window(3, 8);
  const view = await renderHook(useRestoredHistory, {
    place,
    current: left,
    ready: false,
    jumpToSequence,
  });
  await view.rerender({ place, current: window(15, 20), ready: true, jumpToSequence });
  await flush(RESTORED_HISTORY_WAIT_MS.empty + 300);
  expect(given?.aborted).toBe(false);
  expect(view.result.current.window).toEqual(left);
  await view.unmount();
});

const events: SessionEvent[] = Array.from({ length: 6 }, (_, index) => ({
  id: `event-${index + 1}`,
  workspaceId: "w1",
  sessionId: "s1",
  sequence: index + 1,
  type: "user.message",
  payload: { text: `Message ${index + 1}` },
  occurredAt: new Date(1_700_000_000_000 + index * 60_000).toISOString(),
  turnId: null,
}));

/** A page whose header, as in the app, takes its place right after the first commit. */
function Page({ header, children }: { header: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => setShown(header), [header]);
  return (
    <>
      {shown ? <header /> : null}
      {children}
    </>
  );
}

async function timeline(restore: TimelineReadingPlace | null, header = false) {
  const reader = { current: null as (() => TimelineReading | null) | null };
  const view = await renderComponent(
    <Page header={header}>
      {createElement(
        TimelineReadingPlaceContext.Provider,
        { value: { reader, restore, restoring: false } },
        <MessageTimeline events={events} status="idle" turnSummary={{ rolling: true }} />,
      )}
    </Page>,
  );
  const scroller = view.container.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
  return { ...view, reader, scroller };
}

/** Six rows of 200 px in a view of 400 px: happy-dom lays nothing out itself. */
function layOut(): () => void {
  const saved = ["clientHeight", "scrollHeight", "getBoundingClientRect"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const,
  );
  const isScroller = (node: HTMLElement) => node.hasAttribute("data-og-timeline-scroller");
  const viewTop = () => (document.querySelector("header") ? 56 : 0);
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? 400 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? 1_200 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      if (isScroller(this)) return new DOMRect(0, viewTop(), 600, 400);
      const scroller = this.closest<HTMLElement>("[data-og-timeline-scroller]");
      const row = this.closest<HTMLElement>("[data-og-group-key]");
      if (!scroller || !row) return new DOMRect(0, 0, 0, 0);
      const rows = [...scroller.querySelectorAll("[data-og-group-key]")];
      return new DOMRect(0, viewTop() + rows.indexOf(row) * 200 - scroller.scrollTop, 600, 200);
    },
  });
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  };
}

test("a timeline opens where its reader was, and says where that is", async () => {
  const restoreLayout = layOut();
  try {
    const following = await timeline(null);
    await flush(60);
    expect(following.scroller.dataset.ogBottomFollow).toBe("true");
    expect(following.reader.current?.()).toBe("latest");
    const key = [...following.container.querySelectorAll<HTMLElement>("[data-og-group-key]")][2]!
      .dataset.ogGroupKey!;
    await following.unmount();

    const third = { key, offset: -30, sequence: 3 };
    const restored = await timeline(third);
    // At once, not after a frame at the newest message.
    expect(restored.scroller.scrollTop).toBe(430);
    await flush(60);
    expect(restored.scroller.scrollTop).toBe(430);
    expect(restored.scroller.dataset.ogBottomFollow).toBe("false");
    expect(restored.reader.current?.()).toEqual(third);
    await restored.unmount();
  } finally {
    restoreLayout();
  }
});

test("the place holds when the page's header arrives right after", async () => {
  const restoreLayout = layOut();
  try {
    const first = await timeline(null);
    const key = [...first.container.querySelectorAll<HTMLElement>("[data-og-group-key]")][2]!
      .dataset.ogGroupKey!;
    await first.unmount();
    const third = { key, offset: -30, sequence: 3 };
    const restored = await timeline(third, true);
    expect(restored.scroller.scrollTop).toBe(430);
    await flush(60);
    expect(restored.reader.current?.()).toEqual(third);
    await restored.unmount();
  } finally {
    restoreLayout();
  }
});

test("a view that held the place moves to the newest message once the place is given up", async () => {
  const restoreLayout = layOut();
  const reader = { current: null as (() => TimelineReading | null) | null };
  const control = (state: { restore: TimelineReadingPlace | null; givenUp: boolean }) =>
    createElement(
      TimelineReadingPlaceContext.Provider,
      { value: { reader, restoring: !state.givenUp, ...state } },
      <MessageTimeline
        events={state.givenUp ? events.slice(3) : events}
        status="idle"
        turnSummary={{ rolling: true }}
      />,
    );
  try {
    const first = await timeline(null);
    const key = [...first.container.querySelectorAll<HTMLElement>("[data-og-group-key]")][1]!
      .dataset.ogGroupKey!;
    await first.unmount();
    const view = await renderComponent(
      control({ restore: { key, offset: 0, sequence: 2 }, givenUp: false }),
    );
    const scroller = view.container.querySelector<HTMLElement>("[data-og-timeline-scroller]")!;
    expect(scroller.scrollTop).toBe(200);
    await flush(60);
    await view.rerender(control({ restore: null, givenUp: true }));
    expect(scroller.scrollTop).toBe(800);
    await flush(60);
    expect(scroller.dataset.ogBottomFollow).toBe("true");
    await view.unmount();
  } finally {
    restoreLayout();
  }
});
