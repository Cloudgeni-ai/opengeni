// The chip in a chat that says how many cards wait there and in the chats below
// it, and the stack with those alone, over the chat.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { useRef } from "react";
import type { DecisionCard } from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  choicesOnScreen,
  pressCardsAtOnce,
} from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
pressCardsAtOnce();
choicesOnScreen();
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxStoreFor } = await import("@opengeni/react/app/lib/inbox");
const { createDecisionCardsFixture, DECISION_CARDS_FIXTURE_SUBJECT } =
  await import("@opengeni/react/testing/decision-cards");
const { ChatCards, useChatCards, WaitingCardLinks } =
  await import("@opengeni/react/app/routes/session/chat-cards");
const { SessionUiFeaturesProvider } = await import("@opengeni/react/app/lib/session-ui-features");
await import("../navigation-host");

const workspaceId = "22222222-2222-4222-8222-222222222222";
const CHAT = "the-chat";
const NOTHING: string[] = [];

const animate = Element.prototype.animate;
let close: (() => Promise<void>) | null = null;
beforeEach(() => {
  localStorage.clear();
  Element.prototype.animate = function () {
    const play = { onfinish: null as null | (() => void), cancel: () => undefined };
    queueMicrotask(() => play.onfinish?.());
    return play as unknown as Animation;
  };
});
afterEach(async () => {
  await close?.();
  close = null;
  Element.prototype.animate = animate;
});

/** One card in the chat, two in chats below it (one under the other), the rest elsewhere. */
async function open(
  options: {
    enabled?: boolean;
    preset?: "app" | "companion" | "embed";
    /** What the chat itself asks somebody, by id. */
    asked?: string[];
    /** Those of them that are a card for this person. */
    mine?: string[];
  } = {},
) {
  const cards = createDecisionCardsFixture({ pictures: {} });
  let reads = 0;
  const below = (each: DecisionCard) => (each.id === "merge" ? { ...each, sessionId: CHAT } : each);
  const context = {
    client: {
      ...cards.client,
      listDecisionCards: async () => {
        reads += 1;
        if (options.enabled === false) return { enabled: false, cards: [] };
        const read = await cards.client.listDecisionCards();
        return {
          ...read,
          cards: [
            ...read.cards.map(below),
            ...(options.mine ?? []).map((sourceKey) => ({
              ...read.cards[0]!,
              id: sourceKey,
              sessionId: CHAT,
              request: { kind: "question" as const, sourceKey, round: null },
            })),
          ],
          sessionParents: {
            "chat-usage": CHAT,
            "chat-email": "chat-usage",
            "chat-digest": "another-chat",
          },
        };
      },
      listInbox: async () => ({ items: [], unreadCount: 0, needsYouCount: 0 }),
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { voiceInput: { available: false }, mcpServers: [] },
    accessContext: {
      mode: "managed",
      subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: [{ id: workspaceId, name: "Personal" }],
  } as unknown as AppContextValue;

  function Chat() {
    const state = useChatCards(CHAT, options.asked ?? NOTHING);
    const composer = useRef<HTMLDivElement>(null);
    return (
      <WaitingCardLinks workspaceId={workspaceId}>
        {state.covers ? <i data-covers="" /> : null}
        {state.waiting ? (
          <button type="button" data-chip="" onClick={state.waiting.onOpen}>
            {state.waiting.count}
          </button>
        ) : null}
        <ChatCards sessionId={CHAT} open={state.open} onClose={state.onClose} composer={composer} />
        <div ref={composer}>
          <textarea defaultValue="half a thought" />
        </div>
      </WaitingCardLinks>
    );
  }
  const root = createRootRoute();
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/", component: Chat }),
      createRoute({
        getParentRoute: () => root,
        path: "/workspaces/$workspaceId/sessions/$sessionId",
        component: Chat,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <SessionUiFeaturesProvider preset={options.preset}>
        <RouterProvider router={router} />
      </SessionUiFeaturesProvider>
    </AppContext.Provider>,
  );
  // Whoever shows the inbox entry reads the stack first.
  const inbox = inboxStoreFor(context);
  const stop = inbox.subscribe(() => undefined);
  await actRun(() => inbox.refresh());
  close = async () => {
    stop();
    await view.unmount();
  };
  return { ...cards, context, inbox, router, reads: () => reads };
}

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));
async function until(what: () => boolean) {
  for (let tries = 0; tries < 200 && !what(); tries += 1) await pass(25);
  expect(what()).toBe(true);
}
const chip = () => document.querySelector<HTMLElement>("[data-chip]");
const covers = () => document.querySelector("[data-covers]") !== null;
const count = () => chip()?.textContent ?? null;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const title = () =>
  dialog()?.querySelector('[data-decision-card][data-mode="current"] h2')?.textContent ?? null;
const button = (label: string) =>
  [...(dialog()?.querySelectorAll<HTMLElement>("button") ?? [])].find(
    (each) =>
      !each.closest("[inert]") &&
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === label,
  );
const key = (name: string) =>
  actRun(() => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });
/** Presses the button that says yes, or sends the choice that is picked. */
const answer = () =>
  actRun(() =>
    dialog()!
      .querySelector<HTMLElement>('[data-mode="current"] button[data-variant="default"]')!
      .click(),
  );
const openCards = async () => {
  await until(() => chip() !== null);
  await actRun(() => {
    chip()!.focus();
    chip()!.click();
  });
  await until(() => title() !== null);
};

test("the chip counts this chat's cards and those below it, and opens just them", async () => {
  await open();
  await until(() => count() === "3");
  // It never opens by itself.
  expect(dialog()).toBeNull();
  await openCards();
  expect(dialog()!.textContent).toContain("Cards in this chat");
  expect(title()).toContain("Merge the fix");
  // A card from a chat below says which chat it is from.
  expect(
    dialog()!.querySelector('[data-mode="current"] a[aria-label^="Open chat, "]'),
  ).not.toBeNull();

  // Left and right answer nothing here either.
  for (const name of ["ArrowRight", "ArrowLeft"]) await key(name);
  expect(count()).toBe("3");
  expect(title()).toContain("Merge the fix");
  await answer();
  await until(() => title() !== null && !title()!.includes("Merge the fix"));
  expect(count()).toBe("2");
  await key("u");
  await until(() => title()!.includes("Merge the fix"));
  expect(count()).toBe("3");

  // Back in the chat, with the words begun there.
  await until(() => button("Close") !== undefined);
  await actRun(() => button("Close")!.click());
  await until(() => dialog() === null);
  expect(document.querySelector("textarea")!.value).toBe("half a thought");
  await until(() => document.activeElement === chip());
  expect(count()).toBe("3");
});

test("after the last answer has gone out it closes by itself, and the chip is gone", async () => {
  const { answers, inbox } = await open();
  await openCards();
  for (let left = 2; left >= 0; left -= 1) {
    await answer();
    await until(() => (count() ?? "0") === String(left));
  }
  // The time to undo the last one is still running.
  expect(dialog()!.textContent).toContain("Nothing more is waiting here");
  await actRun(() => inbox.cards!.store!.flush());
  await until(() => dialog() === null);
  expect(answers).toHaveLength(3);
  expect(chip()).toBeNull();
});

test("it can be closed while Undo shows, and the answer goes out once", async () => {
  const { answers, inbox } = await open();
  await openCards();
  await answer();
  await until(() => button("Undo") !== undefined);
  await actRun(() => button("Close")!.click());
  await until(() => dialog() === null);
  expect(answers).toHaveLength(0);
  expect(count()).toBe("2");
  // Its time runs on in the chat.
  await pass(4_000);
  await until(() => answers.length > 0);
  await actRun(() => inbox.cards!.store!.flush());
  await pass(50);
  expect(answers).toHaveLength(1);
  expect(count()).toBe("2");
});

test("a card's link to its chat closes the cards", async () => {
  const { router } = await open();
  await openCards();
  await actRun(() =>
    dialog()!
      .querySelector<HTMLElement>('[data-mode="current"] a[aria-label^="Open chat, "]')!
      .click(),
  );
  await until(() => dialog() === null);
  expect(router.state.location.pathname).toEndWith(`/sessions/${CHAT}`);
});

test("a chat keeps the cards up to date where nothing else shows them", async () => {
  const { reads, answerForThem } = await open();
  await until(() => count() === "3");
  const before = reads();
  // Just read: coming back to the page doesn't ask again.
  await actRun(() => void window.dispatchEvent(new Event("focus")));
  expect(reads()).toBe(before);
  answerForThem("usage");
  const now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now + 60_000);
  try {
    await actRun(() => void window.dispatchEvent(new Event("focus")));
    await until(() => count() === "2");
  } finally {
    clock.mockRestore();
  }
  expect(reads()).toBe(before + 1);
});

for (const preset of ["companion", "embed"] as const) {
  test(`the ${preset} preset shows no chip and doesn't keep the cards up to date`, async () => {
    const { inbox, reads } = await open({ preset, asked: ["q"], mine: ["q"] });
    // The person has cards here, which the app's own chat would show.
    await until(() => inbox.cards!.getSnapshot()?.enabled === true);
    await pass(50);
    const before = reads();
    const now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now + 60_000);
    try {
      await actRun(() => void window.dispatchEvent(new Event("focus")));
      await pass(50);
    } finally {
      clock.mockRestore();
    }
    expect(reads()).toBe(before);
    expect(chip()).toBeNull();
    // What the chat asks is still pointed at.
    expect(covers()).toBe(false);
  });
}

test("the chat's own questions are covered only when every one is the person's card", async () => {
  await open({ asked: ["q", "r"], mine: ["q", "r"] });
  await until(() => count() === "5");
  expect(covers()).toBe(true);
  await close!();
  // Somebody else is asked the second one, though the chip shows here too.
  await open({ asked: ["q", "r"], mine: ["q"] });
  await until(() => count() === "4");
  expect(covers()).toBe(false);
});

test("without decision cards a chat shows nothing and asks for nothing more", async () => {
  const { reads } = await open({ enabled: false });
  await pass(50);
  const before = reads();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now + 60_000);
  try {
    await actRun(() => void window.dispatchEvent(new Event("focus")));
    await pass(50);
  } finally {
    clock.mockRestore();
  }
  expect(reads()).toBe(before);
  expect(chip()).toBeNull();
  expect(dialog()).toBeNull();
});
