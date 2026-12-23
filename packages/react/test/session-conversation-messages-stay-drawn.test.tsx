// The packaged chat renders again for each key typed, each new event and each
// render of the host's page. Messages already on screen must sit those out: an
// option made anew by the chat reaches every message and redraws them all.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import { SessionConversation } from "../src/components/session-conversation";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

registerDom();

let previousObserver: PropertyDescriptor | undefined;
beforeEach(() => {
  previousObserver = Object.getOwnPropertyDescriptor(globalThis, "IntersectionObserver");
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      observe() {}
      disconnect() {}
    },
  });
});
afterEach(() => {
  if (previousObserver) Object.defineProperty(globalThis, "IntersectionObserver", previousObserver);
  else Reflect.deleteProperty(globalThis, "IntersectionObserver");
});

function event(
  sequence: number,
  turnId: string,
  type: string,
  payload: Record<string, unknown>,
): SessionEvent {
  return {
    id: `event-${sequence}`,
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence,
    type,
    payload,
    occurredAt: new Date(0).toISOString(),
    turnId,
    clientEventId: null,
  } as unknown as SessionEvent;
}

const history = [
  event(1, "turn-1", "user.message", { text: "What changed?" }),
  event(2, "turn-1", "turn.started", {}),
  event(3, "turn-1", "agent.message.completed", { text: "Two files changed." }),
  event(4, "turn-1", "turn.completed", {}),
];

/** React gives a drawn element new props each time its component renders. */
function drawnProps(node: Element): unknown {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return (node as unknown as Record<string, unknown>)[key!];
}

async function openChat() {
  const pending: SessionEvent[] = [];
  let wake: (() => void) | null = null;
  const effectiveControl = {
    state: "active",
    directState: "active",
    override: null,
    primaryBlocker: null,
    settlement: null,
  };
  const client = fakeClient({
    getSession: async () =>
      ({
        id: SESSION_ID,
        status: "idle",
        effectiveControl,
        unread: false,
        tools: [],
        lastSequence: 4,
      }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [], effectiveControl }) as never,
    listHumanInputRequests: async () => [],
    listEvents: async () => history,
    streamEvents: async function* (_workspace, _session, options) {
      while (!options?.signal?.aborted) {
        const next = pending.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
    updateSessionAttention: async () => ({}) as never,
  });
  const chat = (className: string) => (
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
      className={className}
    />
  );
  const view = await renderComponent(chat("first"));
  const messages = () => [...view.container.querySelectorAll("[data-og-timeline-group-anchor]")];
  for (let i = 0; i < 100 && messages().length < 2; i++) await flush(10);
  await flush(100);
  expect(view.container.textContent).toContain("Two files changed.");
  const before = messages();
  expect(before.length).toBeGreaterThanOrEqual(2);
  const drawn = before.map(drawnProps);
  return {
    view,
    rerender: (className: string) => view.rerender(chat(className)),
    push: async (next: SessionEvent) => {
      pending.push(next);
      wake?.();
      await flush(50);
    },
    /** Which of the messages first on screen were drawn again. */
    redrawn: () => {
      expect(messages().slice(0, before.length)).toEqual(before);
      return before.map((node, index) => drawnProps(node) !== drawn[index]);
    },
    none: before.map(() => false),
  };
}

describe("messages in the packaged chat stay drawn", () => {
  test("when the host's page renders again", async () => {
    const chat = await openChat();
    try {
      await chat.rerender("second");
      await flush(20);
      expect(chat.view.container.querySelector("[data-og-conversation]")?.className).toContain(
        "second",
      );
      expect(chat.redrawn()).toEqual(chat.none);
    } finally {
      await chat.view.unmount();
    }
  });

  test("while someone types a message", async () => {
    const chat = await openChat();
    try {
      const field = chat.view.container.querySelector("textarea")!;
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;
      for (const text of ["T", "Th", "Tha", "Than", "Thank"])
        await actRun(() => {
          setValue.call(field, text);
          const { onChange } = drawnProps(field) as { onChange: (event: unknown) => void };
          onChange({ target: field, currentTarget: field });
        });
      // Long enough for the draft to be saved, which renders the chat again.
      await flush(1_500);
      expect(field.value).toBe("Thank");
      expect(chat.redrawn()).toEqual(chat.none);
    } finally {
      await chat.view.unmount();
    }
  });

  test("when a new message arrives, except the last one", async () => {
    const chat = await openChat();
    try {
      await chat.push(event(5, "turn-2", "user.message", { text: "Now make it green" }));
      for (
        let i = 0;
        i < 50 && !chat.view.container.textContent?.includes("Now make it green");
        i++
      )
        await flush(10);
      expect(chat.view.container.textContent).toContain("Now make it green");
      // The last message before it now has a successor, so it may draw again.
      expect(chat.redrawn().slice(0, -1)).toEqual(chat.none.slice(0, -1));
    } finally {
      await chat.view.unmount();
    }
  });
});
