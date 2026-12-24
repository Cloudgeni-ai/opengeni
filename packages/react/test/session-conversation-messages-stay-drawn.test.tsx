// The packaged chat renders again for each key typed, each new event and each
// render of the host's page. Messages already on screen must sit those out: an
// option made anew by the chat reaches every message and redraws them all.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import {
  SessionConversation,
  type SessionConversationProps,
} from "../src/components/session-conversation";
import { OpenGeniLinkProvider, type OpenGeniLinkResolver } from "../src/components/open-geni-links";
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

type HostProps = Partial<SessionConversationProps>;

async function openChat(
  first: HostProps = {},
  events: SessionEvent[] = history,
  providerLinks?: OpenGeniLinkResolver,
) {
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
        lastSequence: events.length,
      }) as never,
    getQueue: async () => ({ items: [], pendingInputs: [], effectiveControl }) as never,
    listHumanInputRequests: async () => [],
    listEvents: async () => events,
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
  const conversation = (className: string, host: HostProps) => (
    <SessionConversation
      client={client}
      workspaceId={WORKSPACE_ID}
      sessionId={SESSION_ID}
      modelPicker={false}
      className={className}
      {...(host as object)}
    />
  );
  const chat = (className: string, host: HostProps) =>
    providerLinks ? (
      <OpenGeniLinkProvider resolveLink={providerLinks}>
        {conversation(className, host)}
      </OpenGeniLinkProvider>
    ) : (
      conversation(className, host)
    );
  const view = await renderComponent(chat("first", first));
  const messages = () => [...view.container.querySelectorAll("[data-og-timeline-group-anchor]")];
  for (let i = 0; i < 100 && messages().length < 2; i++) await flush(10);
  await flush(100);
  expect(view.container.textContent).toContain("Two files changed.");
  const before = messages();
  expect(before.length).toBeGreaterThanOrEqual(2);
  const drawn = before.map(drawnProps);
  return {
    view,
    rerender: (className: string, host: HostProps = first) => view.rerender(chat(className, host)),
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

async function typeText(chat: Awaited<ReturnType<typeof openChat>>, texts: string[]) {
  const field = chat.view.container.querySelector("textarea")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  for (const text of texts)
    await actRun(() => {
      setValue.call(field, text);
      const { onChange } = drawnProps(field) as { onChange: (event: unknown) => void };
      onChange({ target: field, currentTarget: field });
    });
  // Long enough for the draft to be saved, which renders the chat again.
  await flush(1_500);
  expect(field.value).toBe(texts.at(-1)!);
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
      await typeText(chat, ["T", "Th", "Tha", "Than", "Thank"]);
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

const needsAccess = [
  ...history.slice(0, 3),
  event(4, "turn-1", "tool.auth_needed", {
    serverId: "opengeni",
    toolName: "capability_authorization_request",
    reason: "not_connected",
    capability: {
      id: "api:connected-machine",
      name: "Your computer",
      kind: "api",
      source: "built_in",
      action: "connect",
      rationale: "Run the tests there.",
      requiredVariables: [],
    },
  }),
  event(5, "turn-1", "turn.completed", {}),
];

describe("what a host draws in the packaged chat stays current", () => {
  test("a card from an unchanged function follows each host render, not each key", async () => {
    let status = "Waiting";
    const timelineProps = { renderAuthNeeded: () => <p data-host-card="">{status}</p> };
    const chat = await openChat({ timelineProps }, needsAccess);
    const card = () => chat.view.container.querySelector("[data-host-card]")?.textContent;
    try {
      expect(card()).toBe("Waiting");
      await typeText(chat, ["T", "Th"]);
      expect(chat.redrawn()).toEqual(chat.none);
      status = "Approved";
      await chat.rerender("second");
      expect(card()).toBe("Approved");
    } finally {
      await chat.view.unmount();
    }
  });

  test("a card that failed is tried again when the host renders", async () => {
    let ready = false;
    const timelineProps = {
      renderAuthNeeded: () => {
        if (!ready) throw new Error("not ready");
        return <p data-host-card="">Ready</p>;
      },
    };
    const reported = console.error;
    console.error = () => {};
    const chat = await openChat({ timelineProps }, needsAccess);
    const card = () => chat.view.container.querySelector("[data-host-card]")?.textContent;
    try {
      expect(card()).toBeUndefined();
      ready = true;
      await chat.rerender("second");
      expect(card()).toBe("Ready");
    } finally {
      console.error = reported;
      await chat.view.unmount();
    }
  });

  test("messages follow a link resolver given as a prop or through the provider", async () => {
    const resolveLink: OpenGeniLinkResolver = () => null;
    for (const throughProvider of [false, true]) {
      const chat = throughProvider
        ? await openChat({}, history, resolveLink)
        : await openChat({ resolveLink });
      try {
        await typeText(chat, ["T", "Th"]);
        expect(chat.redrawn()).toEqual(chat.none);
        await chat.rerender("second");
        expect(chat.redrawn()).toEqual(chat.none.map(() => true));
      } finally {
        await chat.view.unmount();
      }
    }
  });

  test("the computer card follows its connection: added, edited, replaced and removed", async () => {
    const connection = { productName: "Acme", downloadUrl: "https://acme.example/desktop" };
    const chat = await openChat({}, needsAccess);
    const names = (product: string) => chat.view.container.textContent!.includes(product);
    try {
      expect(names("Acme")).toBe(false);
      await chat.rerender("second", { computerConnection: connection });
      expect(names("Acme")).toBe(true);
      connection.productName = "Globex";
      await chat.rerender("third", { computerConnection: connection });
      expect(names("Globex")).toBe(true);
      await chat.rerender("fourth", {
        computerConnection: { ...connection, productName: "Initech" },
      });
      expect(names("Initech")).toBe(true);
      await chat.rerender("fifth", {});
      expect(names("Initech")).toBe(false);
    } finally {
      await chat.view.unmount();
    }
  });
});
