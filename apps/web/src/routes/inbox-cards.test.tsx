import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ReactNode } from "react";
import type { InboxItem } from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxRailBadge, inboxStoreFor } = await import("@opengeni/react/app/lib/inbox");
const { createDecisionCardsFixture, DECISION_CARDS_FIXTURE_SUBJECT } =
  await import("@opengeni/react/testing/decision-cards");
const { WindowBarPageTitle } = await import("@opengeni/react/app/components/window-bar");
await import("../navigation-host");
const { InboxRoute } = await import("./inbox");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";

/** Cards leave at once, and the page is wide enough for the list beside them. */
const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
const animate = Element.prototype.animate;
let pageWidth = 1200;
beforeEach(() => {
  pageWidth = 1200;
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => pageWidth,
  });
  Element.prototype.animate = function () {
    const play = { onfinish: null as null | (() => void), cancel: () => undefined };
    queueMicrotask(() => play.onfinish?.());
    return play as unknown as Animation;
  };
});
afterEach(() => {
  if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
  else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  Element.prototype.animate = animate;
});

const question: InboxItem = {
  id: "00000000-0000-4000-8000-000000000001",
  workspaceId,
  sessionId: "10000000-0000-4000-8000-000000000001",
  sessionTitle: "Staging cluster",
  kind: "approval",
  sourceKey: "restart",
  title: "Run a command on the staging cluster",
  subtitle: "",
  body: "",
  facts: [],
  link: null,
  eventSequence: null,
  choices: [],
  urgency: "normal",
  status: "open",
  unread: false,
  snoozedUntil: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  resolvedAt: null,
};

function fixture(
  options: {
    items?: InboxItem[];
    enabled?: boolean;
    offline?: boolean;
    empty?: boolean;
    choose?: boolean;
  } = {},
) {
  const cards = createDecisionCardsFixture({
    ...(options.offline ? { scenario: "offline" as const } : {}),
    ...(options.choose ? { scenario: "choose" as const } : {}),
    pictures: { "usage-a": "a.webp", "usage-b": "b.webp" },
  });
  const items = options.items ?? [];
  let reads = 0;
  const context = {
    client: {
      ...cards.client,
      listDecisionCards: async () => {
        reads += 1;
        if (options.enabled === false) return { enabled: false, cards: [] };
        if (options.empty) return { enabled: true, cards: [] };
        return await cards.client.listDecisionCards();
      },
      listInbox: async () => ({
        items,
        unreadCount: 0,
        needsYouCount: items.length,
      }),
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { voiceInput: { available: false }, mcpServers: [] },
    accessContext: {
      mode: "managed",
      subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: [{ id: workspaceId, accountId, name: "Personal" }],
  } as unknown as AppContextValue;
  return { ...cards, context, cardReads: () => reads };
}

async function render(context: AppContextValue, page: () => ReactNode) {
  const router = createRouter({
    routeTree: createRootRoute({ component: page }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
}

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function until(what: () => boolean) {
  for (let tries = 0; tries < 200 && !what(); tries += 1) await pass(25);
  expect(what()).toBe(true);
}

/** The card on screen, by its question. */
const current = () =>
  document.querySelector('[data-decision-card][data-mode="current"] h2')?.textContent ?? null;

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) =>
      !each.closest("[inert]") &&
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === label,
  );

const key = (name: string, target: EventTarget = document.body) =>
  actRun(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

const leavePage = () => actRun(() => window.dispatchEvent(new Event("pagehide")));

const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";
const USAGE = "Which Usage page should the phone get?";
const REPLY = "Send this reply to Nordlys Hosting?";

async function open(
  options: Parameters<typeof fixture>[0] = {},
  search: { card?: string; view?: "more" } = {},
) {
  const cards = fixture(options);
  const view = await render(cards.context, () => (
    <InboxRoute workspaceId={workspaceId} {...search} />
  ));
  if (options.empty) await until(() => document.querySelector("h2")?.textContent !== undefined);
  else if (options.enabled !== false && !search.view) await until(() => current() !== null);
  else await pass(400);
  return { ...cards, ...view };
}

test("where cards are off, the inbox stays the list it was", async () => {
  const view = await open({ items: [question], enabled: false });
  try {
    expect(document.querySelector("[data-decision-deck]")).toBeNull();
    expect(view.container.textContent).toContain(question.title);
    // Someone without cards is asked about again on a hint, not with every read.
    const store = inboxStoreFor(view.context);
    const before = view.cardReads();
    await actRun(() => store.refresh());
    expect(view.cardReads()).toBe(before);
    await actRun(() => store.invalidate());
    expect(view.cardReads()).toBe(before + 1);
  } finally {
    await view.unmount();
  }
});

test("cards are the inbox, and what isn't a card stays one click away", async () => {
  const view = await open({ items: [question] });
  try {
    expect(current()).toBe(MERGE);
    expect(view.container.textContent).toContain("1 approval or question is waiting");
    // Six decisions and the approval; what is only good to know isn't counted.
    const { snapshot, cards } = inboxStoreFor(view.context);
    expect(inboxRailBadge(snapshot.data, undefined, cards!.getSnapshot())).toEqual({
      count: 7,
      updates: 0,
    });
  } finally {
    await view.unmount();
  }
  const more = await open({ items: [question] }, { view: "more" });
  try {
    expect(document.querySelector("[data-decision-deck]")).toBeNull();
    expect(more.container.querySelector("h1")?.textContent).toBe("Also in your inbox");
    expect(more.container.textContent).toContain(question.title);
  } finally {
    await more.unmount();
  }
});

test("an empty stack never says all is done while an approval waits", async () => {
  const page = async (items: InboxItem[]) => {
    const view = await open({ items, empty: true });
    try {
      return view.container.textContent ?? "";
    } finally {
      await view.unmount();
    }
  };
  const waiting = await page([question]);
  expect(waiting).toContain("No cards are waiting");
  expect(waiting).not.toContain("Nothing");
  expect(await page([])).toContain("Nothing is waiting on you");
});

test("in the macOS app the page's name is in the window bar, not over the card too", async () => {
  const { context } = fixture();
  const view = await render(context, () => (
    <WindowBarPageTitle enabled>
      <InboxRoute workspaceId={workspaceId} />
    </WindowBarPageTitle>
  ));
  try {
    await until(() => current() !== null);
    expect(view.container.querySelector("[data-window-bar-title]")?.textContent).toBe("Inbox");
    const heading = view.container.querySelector("[data-decision-deck] h1");
    expect(heading?.textContent).toBe("Inbox");
    expect(heading?.className).toContain("sr-only");
  } finally {
    await view.unmount();
  }
});

test("an answer goes out when the time to undo is over, or when the page closes", async () => {
  const view = await open();
  try {
    await key("ArrowRight");
    expect(current()).toBe(USAGE);
    expect(view.container.textContent).toContain("You: Merge");
    await pass(50);
    expect(view.answers).toEqual([]);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "yes" });
  } finally {
    await view.unmount();
  }
});

test("an answer that can't go out says so under the card until it does", async () => {
  const view = await open({ offline: true });
  const unsent = "1\u00a0not sent yet. It goes out when you're online.";
  try {
    await key("ArrowRight");
    expect(view.container.textContent).not.toContain(unsent);
    await leavePage();
    await until(() => view.container.textContent!.includes(unsent));
    view.setOnline(true);
    await actRun(() => window.dispatchEvent(new Event("online")));
    await until(() => view.answers.length === 1);
    await until(() => !view.container.textContent!.includes(unsent));
  } finally {
    await view.unmount();
  }
});

test("undo brings the card back and sends nothing", async () => {
  const view = await open();
  try {
    await key("ArrowLeft");
    expect(current()).toBe(USAGE);
    await key("u");
    expect(current()).toBe(MERGE);
    await leavePage();
    await pass(400);
    expect(view.answers).toEqual([]);
  } finally {
    await view.unmount();
  }
});

test("the arrows look through the cards, and a digit picks a choice", async () => {
  const view = await open();
  try {
    await key("ArrowDown");
    expect(current()).toBe(USAGE);
    await key("k");
    expect(current()).toBe(MERGE);
    await key("k");
    expect(current()).toBe(MERGE);
    await key("j");
    expect(button("Pick What's left")).toBeDefined();
    await key("2");
    expect(button("Pick Day by day")).toBeDefined();
    // On a choice, up and down belong to the choices.
    const radio = document.querySelector<HTMLInputElement>(
      '[data-decision-card][data-mode="current"] input[type="radio"]',
    )!;
    await key("ArrowDown", radio);
    expect(current()).toBe(USAGE);
    await key("ArrowRight", radio);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "choice", choiceId: "b" });
  } finally {
    await view.unmount();
  }
});

test("a card says which choice is suggested, and one that suggests none waits for a pick", async () => {
  const choices = () =>
    [
      ...document.querySelectorAll<HTMLInputElement>(
        '[data-decision-card][data-mode="current"] input[type="radio"]',
      ),
    ].map((radio) => [radio.closest("label")?.textContent, radio.checked]);
  let view = await open();
  try {
    await key("ArrowDown");
    expect(choices()).toEqual([
      ["What's leftSuggested · One number", true],
      ["Day by dayA chart", false],
    ]);
  } finally {
    await view.unmount();
  }
  view = await open({ choose: true });
  try {
    expect(choices().length).toBeGreaterThan(1);
    expect(choices().every(([label, on]) => !on && !String(label).includes("Suggested"))).toBe(
      true,
    );
    expect(button("Pick one first")?.disabled).toBe(true);
    // Neither the key for yes nor leaving the page sends an answer nobody picked.
    await key("ArrowRight");
    await leavePage();
    await pass(50);
    expect(view.answers).toHaveLength(0);
    await key("1");
    expect(button("Pick one first")).toBeUndefined();
    await key("ArrowRight");
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "choice" });
  } finally {
    await view.unmount();
  }
});

test("writing an answer never presses a key of the stack; Enter sends it and Esc keeps it", async () => {
  const view = await open();
  try {
    await actRun(() => button("Say what you want")!.click());
    const input = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(document.activeElement).toBe(input());
    const write = (value: string) =>
      actRun(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          input(),
          value,
        );
        input().dispatchEvent(new Event("input", { bubbles: true }));
      });
    await write("Wait until Monday");
    for (const name of ["ArrowRight", "l", "u", "j", "1"]) await key(name, input());
    expect(current()).toBe(MERGE);
    await key("Escape", input());
    expect(document.querySelector("textarea")).toBeNull();
    // The keyboard stays on the card.
    expect(document.activeElement?.getAttribute("data-mode")).toBe("current");
    await actRun(() => button("Say what you want")!.click());
    expect(input().value).toBe("Wait until Monday");
    await key("Enter", input());
    expect(current()).toBe(USAGE);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "words", text: "Wait until Monday" });
    expect(view.answers[0]).not.toHaveProperty("dictationRecordingIds");
  } finally {
    await view.unmount();
  }
});

test("a card asked for comes up first, once", async () => {
  const view = await open({}, { card: "email" });
  try {
    await until(() => current() === REPLY);
    await key("ArrowUp");
    expect(current()).toBe(USAGE);
    await pass(50);
    expect(current()).toBe(USAGE);
  } finally {
    await view.unmount();
  }
});

test("a finger's swipe answers past the line and lets go before it; a mouse never drags", async () => {
  pageWidth = 390;
  const view = await open();
  try {
    const drag = async (pointerType: string, dx: number) => {
      const card = document.querySelector<HTMLElement>(
        '[data-decision-card][data-mode="current"]',
      )!;
      const send = (type: string, x: number) =>
        actRun(() => {
          card.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: 300,
              isPrimary: true,
              pointerId: 1,
              pointerType,
            }),
          );
        });
      await send("pointerdown", 150);
      for (const part of [0.25, 0.5, 0.75, 1]) {
        await pass(30);
        await send("pointermove", 150 + dx * part);
      }
      // Held still, so that how far it went decides, not how fast.
      await pass(200);
      await send("pointerup", 150 + dx);
    };
    await drag("mouse", 200);
    expect(current()).toBe(MERGE);
    await drag("touch", 40);
    expect(current()).toBe(MERGE);
    await drag("touch", 200);
    expect(current()).toBe(USAGE);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "yes" });
  } finally {
    await view.unmount();
  }
});
