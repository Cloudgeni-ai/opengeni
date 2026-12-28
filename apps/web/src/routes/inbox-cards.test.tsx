import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { ReactNode } from "react";
import type { InboxItem } from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  choicesOnScreen,
  pressCardsAtOnce,
} from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
pressCardsAtOnce();
const screen = choicesOnScreen();
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxRailBadge, inboxStoreFor } = await import("@opengeni/react/app/lib/inbox");
const { DecisionStackStore } = await import("@opengeni/react/decision-cards-model");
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
  // The cards are from other workspaces than the page's: inbox-cards-workspaces.test.tsx has that.
  localStorage.setItem(
    `opengeni:decision-cards:all-workspaces:${DECISION_CARDS_FIXTURE_SUBJECT}`,
    "1",
  );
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
    /** The cards can't be read. */
    broken?: boolean;
    choose?: boolean;
    scenario?: "words" | "suggests-no";
  } = {},
) {
  const cards = createDecisionCardsFixture({
    ...(options.offline ? { scenario: "offline" as const } : {}),
    ...(options.choose ? { scenario: "choose" as const } : {}),
    ...(options.scenario ? { scenario: options.scenario } : {}),
    pictures: { "usage-a": "a.webp", "usage-b": "b.webp" },
  });
  const items = options.items ?? [];
  let reads = 0;
  let sent = 0;
  const context = {
    client: {
      ...cards.client,
      listDecisionCards: async () => {
        reads += 1;
        if (options.enabled === false) return { enabled: false, cards: [] };
        if (options.empty) return { enabled: true, cards: [] };
        if (options.broken) throw new Error("offline");
        return await cards.client.listDecisionCards();
      },
      answerDecisionCard: async (
        ...request: Parameters<typeof cards.client.answerDecisionCard>
      ) => {
        sent += 1;
        return await cards.client.answerDecisionCard(...request);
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
  return { ...cards, context, cardReads: () => reads, sent: () => sent };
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

/** What letting go to the right would answer. */
const flag = () =>
  document.querySelector('[data-decision-card][data-mode="current"] > .left-3\\.5')?.textContent ??
  null;

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) =>
      !each.closest("[inert]") &&
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === label,
  );

/** Opens the answer; shows the words begun on the card, if any. */
const writeButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("[data-write]")].find(
    (each) => !each.closest("[inert]"),
  )!;

const press = (label: string) => actRun(() => button(label)!.click());

const key = (name: string, target: EventTarget = document.body, held: KeyboardEventInit = {}) =>
  actRun(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...held }),
    );
  });

const input = () => document.querySelector<HTMLTextAreaElement>("textarea")!;

const write = (value: string) =>
  actRun(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      input(),
      value,
    );
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });

/** A finger, or a mouse, on the card on screen. */
const point = (type: string, x: number, pointerType = "touch") =>
  actRun(() => {
    document.querySelector('[data-decision-card][data-mode="current"]')!.dispatchEvent(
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

const pull = async (dx: number, pointerType = "touch") => {
  await point("pointerdown", 150, pointerType);
  for (const part of [0.25, 0.5, 0.75, 1]) {
    await pass(30);
    await point("pointermove", 150 + dx * part, pointerType);
  }
  // Held still, so that how far it went decides, not how fast.
  await pass(200);
};

const leavePage = () => actRun(() => window.dispatchEvent(new Event("pagehide")));

const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";
const USAGE = "Which Usage page should the phone get?";
const REPLY = "Send this reply to Nordlys Hosting?";

async function open(
  options: Parameters<typeof fixture>[0] = {},
  search: { card?: string; view?: "more" } = {},
) {
  const cards = fixture(options);
  // Its own address, as in the app: a card is named there, and taken off again.
  const root = createRootRoute();
  const inbox = createRoute({
    getParentRoute: () => root,
    path: "/workspaces/$workspaceId/inbox",
    validateSearch: (raw: Record<string, unknown>) => raw as typeof search,
    component: function Inbox() {
      return <InboxRoute {...inbox.useSearch()} workspaceId={workspaceId} />;
    },
  });
  const address = `/workspaces/${workspaceId}/inbox?${new URLSearchParams(search)}`;
  const router = createRouter({
    routeTree: root.addChildren([inbox]),
    history: createMemoryHistory({ initialEntries: [address] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={cards.context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  const store = inboxStoreFor(cards.context);
  if (options.empty || options.broken)
    await until(() => document.querySelector("h2")?.textContent !== undefined);
  else if (options.enabled !== false && !search.view) await until(() => current() !== null);
  else await pass(400);
  return {
    ...cards,
    ...view,
    router,
    store,
    /** The agent changes a card while it is on screen. */
    change: async (...change: Parameters<typeof cards.change>) => {
      cards.change(...change);
      await actRun(() => store.cards!.store!.refresh());
    },
    /** A notification about a card is clicked. */
    ask: (card: string) =>
      actRun(() => router.navigate({ to: address.split("?")[0]!, search: { card } } as never)),
  };
}

test("where cards are off, the inbox stays the list it was", async () => {
  const view = await open({ items: [question], enabled: false });
  let now: ReturnType<typeof spyOn<DateConstructor, "now">> | undefined;
  try {
    expect(document.querySelector("[data-decision-deck]")).toBeNull();
    expect(view.container.textContent).toContain(question.title);
    // Someone without cards is asked about again on a hint or after five
    // minutes, not with every read.
    const { store } = view;
    const before = view.cardReads();
    const start = Date.now();
    now = spyOn(Date, "now").mockReturnValue(start + 60_000);
    await actRun(() => store.refresh());
    expect(view.cardReads()).toBe(before);
    now.mockReturnValue(start + 6 * 60_000);
    await actRun(() => store.refresh());
    expect(view.cardReads()).toBe(before + 1);
    await actRun(() => store.invalidate());
    expect(view.cardReads()).toBe(before + 2);
  } finally {
    now?.mockRestore();
    await view.unmount();
  }
});

test("cards are the inbox, and what isn't a card stays one click away", async () => {
  const view = await open({ items: [question] });
  try {
    expect(current()).toBe(MERGE);
    expect(view.container.textContent).toContain("1 more thing needs you");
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

test("a no the agent suggests stands out, and the keys and places stay", async () => {
  const { change, answers, unmount } = await open();
  const look = (label: string) => button(label)!.dataset.variant;
  try {
    expect([look("Merge"), look("Don't merge")]).toEqual(["default", "outline"]);
    await change("merge", { suggestedChoiceId: "no" });
    await until(() => look("Don't merge") === "default");
    expect(look("Merge")).toBe("outline");
    const [first, second] = [button("Don't merge")!, button("Merge")!];
    expect(first.compareDocumentPosition(second)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await press("Merge");
    await until(() => current() !== MERGE);
    await leavePage();
    await until(() => answers.length > 0);
    expect(answers).toMatchObject([{ answer: "yes" }]);
  } finally {
    await unmount();
  }
});

test("a note that can't wait says what it is, not only that something is new", async () => {
  const urgent: InboxItem = {
    ...question,
    id: "00000000-0000-4000-8000-000000000002",
    kind: "notification",
    sourceKey: "disk",
    title: "The disk on the build machine is almost full",
    urgency: "time_sensitive",
    unread: true,
  };
  const row = async (items: InboxItem[]) => {
    const view = await open({ items });
    try {
      const [first, last] = view.container.querySelectorAll('a[href*="view=more"]');
      // The way there is always at the foot of the list; what is new stands above the cards too.
      expect((last ?? first)?.textContent).toBe("Also in your inbox");
      return last ? first!.textContent : null;
    } finally {
      await view.unmount();
    }
  };
  expect(await row([{ ...urgent, urgency: "normal" }])).toBe("New updates");
  expect(await row([urgent])).toBe(urgent.title);
  expect(await row([urgent, question])).toBe(`${urgent.title}1 more thing needs you`);
  expect(await row([{ ...urgent, unread: false }])).toBeNull();
});

test("a note stays within reach after it was read, and nothing leads to an empty page", async () => {
  const read: InboxItem = { ...question, kind: "notification", sourceKey: "renew", unread: false };
  const ways = async (items: InboxItem[], empty = false) => {
    const view = await open({ items, empty });
    try {
      return [...view.container.querySelectorAll('a[href*="view=more"]')].map(
        (way) => way.textContent,
      );
    } finally {
      await view.unmount();
    }
  };
  expect(await ways([read])).toEqual(["Also in your inbox"]);
  expect(await ways([read], true)).toEqual(["Also in your inbox"]);
  expect(await ways([])).toEqual([]);
});

test("a narrow window without a card to show has the way to the notes on the page", async () => {
  const read: InboxItem = { ...question, kind: "notification", sourceKey: "renew", unread: false };
  const ways = async (options: Parameters<typeof open>[0]) => {
    const view = await open(options);
    try {
      return [...view.container.querySelectorAll('a[href*="view=more"]')].map(
        (way) => way.textContent,
      );
    } finally {
      await view.unmount();
    }
  };
  for (const none of [{ empty: true }, { broken: true }]) {
    pageWidth = 390;
    expect(await ways({ ...none, items: [read] })).toEqual(["Also in your inbox"]);
    expect(await ways({ ...none, items: [] })).toEqual([]);
    // Beside the cards the list has it already: once is enough.
    pageWidth = 1200;
    expect(await ways({ ...none, items: [read] })).toEqual(["Also in your inbox"]);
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
    await press("Merge");
    expect(current()).toBe(USAGE);
    expect(view.container.textContent).toContain("You: Merge");
    await pass(50);
    expect(view.sent()).toBe(0);
    await leavePage();
    // At once: waiting for the time to undo would lose it with the page.
    expect(view.sent()).toBe(1);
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
    await press("Merge");
    expect(view.container.textContent).not.toContain(unsent);
    await leavePage();
    await until(() => view.container.textContent!.includes(unsent));
    view.setOnline(true);
    const before = view.sent();
    await actRun(() => window.dispatchEvent(new Event("online")));
    // Not only when it would have been tried again anyway.
    expect(view.sent()).toBe(before + 1);
    await until(() => view.answers.length === 1);
    await until(() => !view.container.textContent!.includes(unsent));
  } finally {
    await view.unmount();
  }
});

test("undo brings the card back and sends nothing", async () => {
  const view = await open();
  try {
    await press("Don't merge");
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

test("left and right answer no card, whatever it asks", async () => {
  const view = await open();
  try {
    const { waiting } = view.store.cards!.store!.getSnapshot();
    expect(new Set(waiting.map((card) => card.kind))).toEqual(new Set(["decision", "fyi"]));
    for (const { title } of waiting) {
      expect(current()).toBe(title);
      const card = document.querySelector('[data-decision-card][data-mode="current"]')!;
      for (const name of ["ArrowRight", "ArrowLeft"]) {
        await key(name);
        await key(name, card);
        expect(current()).toBe(title);
      }
      await key("j");
    }
    const { undoable, waiting: still } = view.store.cards!.store!.getSnapshot();
    expect(undoable).toBeNull();
    expect(still.map((card) => card.id)).toEqual(waiting.map((card) => card.id));
    await leavePage();
    await pass(50);
    expect(view.sent()).toBe(0);
    // Nothing under the card says that they do.
    expect(view.container.textContent).toContain("↑↓look through");
    expect(view.container.textContent).not.toMatch(/[←→]/u);
  } finally {
    await view.unmount();
  }
});

test("up and down look through the cards, and a digit picks a choice", async () => {
  const view = await open();
  try {
    await key("ArrowDown");
    expect(current()).toBe(USAGE);
    await key("k");
    expect(current()).toBe(MERGE);
    await key("k");
    expect(current()).toBe(MERGE);
    await key("j");
    expect(button("What's left")).toBeDefined();
    await key("2");
    expect(button("Day by day")).toBeDefined();
    // On a choice, up and down belong to the choices.
    const radio = document.querySelector<HTMLInputElement>(
      '[data-decision-card][data-mode="current"] input[type="radio"]',
    )!;
    await key("ArrowDown", radio);
    expect(current()).toBe(USAGE);
    await press("Day by day");
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "choice", choiceId: "b" });
  } finally {
    await view.unmount();
  }
});

test("a swipe answers with a choice only once that choice has been on screen", async () => {
  const view = await open();
  const scrolled = spyOn(Element.prototype, "scrollBy").mockImplementation(() => undefined);
  try {
    screen.below.add("a");
    await key("j");
    expect(current()).toBe(USAGE);
    // It gives a little and says nothing, and the choices come up instead.
    await pull(140);
    expect(flag()).toBeNull();
    await point("pointerup", 290);
    expect(scrolled).toHaveBeenCalledTimes(1);
    expect(current()).toBe(USAGE);
    // The button names its choice, and a no has nothing to see first.
    expect(button("What's left")?.disabled).toBe(false);
    await actRun(() => screen.scroll());
    await pull(140);
    expect(flag()).toBe("What's left");
    await point("pointerup", 290);
    expect(current()).not.toBe(USAGE);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "choice", choiceId: "a" });
  } finally {
    scrolled.mockRestore();
    await view.unmount();
  }
});

test("picked with a digit, a choice further down is shown before a swipe sends it", async () => {
  const view = await open();
  const scrolled = spyOn(Element.prototype, "scrollBy").mockImplementation(() => undefined);
  try {
    screen.below.add("b");
    await key("j");
    await key("2");
    await pull(140);
    await point("pointerup", 290);
    expect(current()).toBe(USAGE);
    expect(scrolled).toHaveBeenCalledTimes(1);
    await actRun(() => screen.scroll());
    await pull(140);
    await point("pointerup", 290);
    expect(current()).not.toBe(USAGE);
  } finally {
    scrolled.mockRestore();
    await view.unmount();
  }
});

test("a card that only words can answer has no yes button, and no swipe says yes", async () => {
  const view = await open({ scenario: "words" });
  try {
    expect(current()).toBe("Which address should the chairs go to?");
    expect(button("Yes")).toBeUndefined();
    await pull(140);
    expect(flag()).toBeNull();
    await point("pointerup", 290);
    await leavePage();
    await pass(50);
    expect(view.answers).toHaveLength(0);
    expect(current()).toBe("Which address should the chairs go to?");
    // The next one can be turned down.
    await key("j");
    expect(button("Yes")).toBeUndefined();
    expect(current()).toBe("What should the sign by the door say?");
    await press("Only the logo");
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "no" });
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
      ["What's leftRecommended · One number", true],
      ["Day by dayA chart", false],
    ]);
  } finally {
    await view.unmount();
  }
  view = await open({ choose: true });
  try {
    expect(choices().length).toBeGreaterThan(1);
    expect(choices().every(([label, on]) => !on && !String(label).includes("Recommended"))).toBe(
      true,
    );
    expect(button("Pick one first")?.disabled).toBe(true);
    // Leaving the page sends no answer nobody picked.
    await leavePage();
    await pass(50);
    expect(view.answers).toHaveLength(0);
    await key("1");
    expect(button("Pick one first")).toBeUndefined();
    await actRun(() =>
      document
        .querySelector<HTMLElement>(
          '[data-decision-card][data-mode="current"] button[data-variant="default"]',
        )!
        .click(),
    );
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
    await actRun(() => writeButton().click());
    expect(document.activeElement).toBe(input());
    await write("Wait until Monday");
    for (const name of ["ArrowRight", "l", "u", "j", "1"]) await key(name, input());
    expect(current()).toBe(MERGE);
    await key("Escape", input());
    expect(document.querySelector("textarea")).toBeNull();
    // The keyboard stays on the card.
    expect(document.activeElement?.getAttribute("data-mode")).toBe("current");
    await actRun(() => writeButton().click());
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

test("a key counts once, by itself, and only for the stack", async () => {
  const view = await open();
  try {
    for (const held of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      await key("j", document.body, held);
    }
    expect(current()).toBe(MERGE);
    // With a panel open, looking around waits.
    await key("l");
    expect(button("Tomorrow")).toBeUndefined();
    await key("ArrowDown");
    expect(current()).toBe(MERGE);
    await key("Escape");
    await press("Merge");
    expect(current()).toBe(USAGE);
    // Held down since before, it does nothing.
    await key("u", document.body, { repeat: true });
    expect(current()).toBe(USAGE);
    // A "u" in an answer is a letter, also while the last answer can be undone.
    await actRun(() => writeButton().click());
    await key("u", input());
    expect(current()).toBe(USAGE);
    expect(button("Undo")).toBeDefined();
  } finally {
    await view.unmount();
  }
});

test("keys leave the cards alone under an open list", async () => {
  pageWidth = 390;
  const view = await open();
  try {
    await actRun(() =>
      document.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')!.click(),
    );
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await key("j");
    expect(current() ?? MERGE).toBe(MERGE);
    expect(view.store.cards!.store!.getSnapshot().undoable).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("a card that would be cut off gets the room it needs, and keeps it", async () => {
  const sizes = { scrollHeight: 700, clientHeight: 500 };
  const scrolls = (node: Element) => node.matches("[data-decision-card-scroller]");
  const tall = { scrollHeight: 0, clientHeight: 640 };
  const names = ["scrollHeight", "clientHeight"] as const;
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
  for (const name of names) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: Element) {
        return scrolls(this) ? sizes[name] : tall[name];
      },
    });
  }
  const view = await open();
  const rows = () =>
    document.querySelector<HTMLElement>("[data-decision-deck] .grid")!.style.gridTemplateRows;
  try {
    expect(rows()).toContain("840px");
    // The window gives no more than 640, so it isn't asked again.
    sizes.scrollHeight = 900;
    await key("l");
    expect(rows()).toContain("840px");
    await key("Escape");
    // One that fits gets the usual room.
    sizes.scrollHeight = 500;
    await key("j");
    expect(rows()).toContain("640px");
  } finally {
    await view.unmount();
    names.forEach((name, index) => {
      if (saved[index]) Object.defineProperty(HTMLElement.prototype, name, saved[index]);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    });
  }
});

test("a line above the buttons says that a card goes on, until its end has been on screen", async () => {
  const sizes = { scrollHeight: 900, clientHeight: 400 };
  const names = ["scrollHeight", "clientHeight"] as const;
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
  for (const name of names) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: Element) {
        return this.matches("[data-decision-card-scroller]") ? sizes[name] : 640;
      },
    });
  }
  pageWidth = 390;
  const view = await open();
  const top = () => document.querySelector('[data-mode="current"]')!;
  const line = () => top().querySelector<HTMLElement>("[data-decision-more-line]");
  const scroller = () => top().querySelector<HTMLElement>("[data-decision-card-scroller]")!;
  try {
    expect(line()?.textContent).toBe("More below");
    const asked: ScrollToOptions[] = [];
    scroller().scrollTo = ((to: ScrollToOptions) => asked.push(to)) as typeof scrollTo;
    await actRun(() => line()!.click());
    expect(asked.map((each) => each.top)).toEqual([331]);
    const scroll = (to: number) =>
      actRun(() => {
        scroller().scrollTop = to;
        scroller().dispatchEvent(new Event("scroll"));
      });
    await scroll(500);
    expect(line()).toBeNull();
    await scroll(0);
    expect(line()).toBeNull();
    // At phone width the suggestion stands before the text; the rest stays under it.
    const said = [...top().querySelectorAll("dt")].map((each) => each.textContent);
    expect(said.indexOf("I recommend")).toBe(0);
    expect(said.indexOf("If you wait")).toBe(said.length - 1);
  } finally {
    await view.unmount();
    names.forEach((name, index) => {
      if (saved[index]) Object.defineProperty(HTMLElement.prototype, name, saved[index]);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    });
  }
});

test("a panel stays with its card when the agent takes that card back", async () => {
  const view = await open();
  try {
    await actRun(() => writeButton().click());
    expect(input()).not.toBeNull();
    await view.change("merge", { state: "withdrawn" });
    expect(current()).toBe(USAGE);
    expect(input()).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("the keyboard stays on the card after Undo, and when the time to undo is over", async () => {
  const view = await open();
  const undo = async () => {
    await press("Merge");
    expect(current()).toBe(USAGE);
    await actRun(() => button("Undo")!.focus());
    expect(document.activeElement?.textContent).toBe("Undo");
  };
  const focused = () =>
    document.activeElement?.getAttribute("data-mode") === "current"
      ? document.activeElement.querySelector("h2")?.textContent
      : null;
  try {
    await undo();
    await actRun(() => button("Undo")!.click());
    expect(focused()).toBe(MERGE);
    await undo();
    await leavePage();
    expect(button("Undo")).toBeUndefined();
    expect(focused()).toBe(USAGE);
  } finally {
    await view.unmount();
  }
});

test("the keyboard stays where the person went when the time to undo is over", async () => {
  const view = await open();
  try {
    await press("Merge");
    await actRun(() => button("Undo")!.focus());
    // On to the next card's answer, which they are writing when Undo goes.
    await actRun(() => writeButton().click());
    expect(document.activeElement).toBe(input());
    await leavePage();
    expect(button("Undo")).toBeUndefined();
    expect(document.activeElement).toBe(input());
  } finally {
    await view.unmount();
  }
});

test("words that were begun are still there after Later, a button and Undo", async () => {
  const view = await open();
  const begun = async () => {
    await actRun(() => writeButton().click());
    const { value } = input();
    await key("Escape", input());
    return value;
  };
  try {
    await actRun(() => writeButton().click());
    await write("Not before Mon");
    await key("Escape", input());
    await press("Merge");
    expect(current()).toBe(USAGE);
    expect(await begun()).toBe("");
    expect(writeButton().textContent).toBe("Say what you want");
    await key("u");
    // The card shows them before it is opened, so nobody writes them again.
    expect(writeButton().textContent).toBe("Say what you want: Not before Mon");
    expect(await begun()).toBe("Not before Mon");
    await press("Don't merge");
    await key("u");
    expect(await begun()).toBe("Not before Mon");
    await key("l");
    await actRun(() =>
      [...document.querySelectorAll("button")]
        .find((each) => each.textContent?.startsWith("In a week"))!
        .click(),
    );
    expect(current()).toBe(USAGE);
    await key("u");
    expect(current()).toBe(MERGE);
    expect(await begun()).toBe("Not before Mon");
    await leavePage();
    await pass(100);
    expect(view.answers).toEqual([]);
    // Left on the card, they go with the button.
    await press("Merge");
    expect(document.body.textContent).toContain("You: Merge. Not before Mon");
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "yes", text: "Not before Mon" });
  } finally {
    await view.unmount();
  }
});

test("a pick counts on the version of the card it was made on", async () => {
  const view = await open();
  try {
    await key("ArrowDown");
    await key("2");
    expect(button("Day by day")).toBeDefined();
    await view.change("usage", {});
    expect(current()).toBe(USAGE);
    expect(button("Day by day")).toBeUndefined();
    expect(button("What's left")).toBeDefined();
  } finally {
    await view.unmount();
  }
});

test("a card asked for comes up first, once, and again when it is asked for again", async () => {
  const view = await open({}, { card: "email" });
  try {
    await until(() => current() === REPLY);
    expect(view.router.state.location.search).toEqual({});
    await key("ArrowUp");
    expect(current()).toBe(USAGE);
    await pass(50);
    expect(current()).toBe(USAGE);
    await view.ask("email");
    await until(() => current() === REPLY);
  } finally {
    await view.unmount();
  }
});

test("a card asked for that starts waiting later takes its place without a jump", async () => {
  const view = await open({}, { card: "backup" });
  try {
    // Looked for once, by the read that asking for it starts.
    await until(() => view.cardReads() > 1);
    await pass(400);
    expect(current()).toBe(MERGE);
    await view.change("backup", { state: "waiting", awayUntil: null });
    const { waiting } = view.store.cards!.store!.getSnapshot();
    expect(waiting.map((card) => card.id)).toContain("backup");
    expect(current()).toBe(MERGE);
  } finally {
    await view.unmount();
  }
});

test("a finger's swipe answers past the line and lets go before it; a mouse never drags", async () => {
  pageWidth = 390;
  const view = await open();
  try {
    const drag = async (pointerType: string, dx: number) => {
      await pull(dx, pointerType);
      await point("pointerup", 150 + dx, pointerType);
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

test("a swipe answers the card the finger took hold of, not what became of it", async () => {
  pageWidth = 390;
  const view = await open();
  try {
    await pull(200);
    await view.change("merge", { yesLabel: "Merge without the test" });
    await point("pointerup", 350);
    expect(current()).toBe(MERGE);
    expect(document.querySelector("[data-lost-answer]")?.textContent).toContain(
      "The agent changed the card first. It waits for you again.You: Merge",
    );
    await leavePage();
    expect(view.sent()).toBe(0);
    // It is back in place, and answers as it is now.
    expect(
      document.querySelector<HTMLElement>('[data-decision-card][data-mode="current"]')!.style
        .transform,
    ).toBe("");
    await press("Merge without the test");
    expect(current()).toBe(USAGE);
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ answer: "yes", revision: 2 });
  } finally {
    await view.unmount();
  }
});

test("signed in anew, the earlier session's stack sends nothing more", async () => {
  const { context, sent } = fixture();
  const before = inboxStoreFor(context).cards!.open(DecisionStackStore);
  await before.start();
  expect(before.move(before.getSnapshot().current!, { kind: "answer", answer: "yes" })).toBe(true);
  const after = inboxStoreFor({ ...context, accessKeyVersion: 1 }).cards!.open(DecisionStackStore);
  expect(after).not.toBe(before);
  before.flush();
  expect(sent()).toBe(0);
  // The answer isn't lost: the new one has it.
  await after.start();
  expect(after.getSnapshot().unsent.size).toBe(1);
  after.stop();
});
