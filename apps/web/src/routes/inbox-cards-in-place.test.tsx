// A press counts only on a card that has been in its place for a moment, with
// the clock as it is: the second half of a double press answers nothing.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import { choicesOnScreen } from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
choicesOnScreen();
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { DecisionDeck } = await import("@opengeni/react/app/components/decision-cards/deck");
const { DECISION_CARD_ARRIVES_MS, DECISION_CARD_IN_PLACE_MS, DecisionStackStore } =
  await import("@opengeni/react/decision-cards-model");
const {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT,
  DECISION_CARDS_FIXTURE_WORKSPACES,
} = await import("@opengeni/react/testing/decision-cards");
await import("../navigation-host");

const IN_PLACE = DECISION_CARD_ARRIVES_MS + DECISION_CARD_IN_PLACE_MS;
const real = performance.now;
const animate = Element.prototype.animate;
/** The clock stands still until a test moves it. */
let clock = 0;
beforeEach(() => {
  localStorage.clear();
  clock = 1_000;
  performance.now = () => clock;
  Element.prototype.animate = function () {
    const play = { onfinish: null as null | (() => void), cancel: () => undefined };
    queueMicrotask(() => play.onfinish?.());
    return play as unknown as Animation;
  };
});
let close: (() => Promise<void>) | null = null;
afterEach(async () => {
  await close?.();
  close = null;
  performance.now = real;
  Element.prototype.animate = animate;
});

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));
async function until(what: () => boolean) {
  for (let tries = 0; tries < 400 && !what(); tries += 1) await pass(25);
  expect(what()).toBe(true);
}

const card = () =>
  document.querySelector<HTMLElement>('[data-decision-card][data-mode="current"]')!;
const button = (label: string) =>
  [...card().querySelectorAll<HTMLElement>("button")].find(
    (each) => !each.closest("[inert]") && each.textContent?.trim() === label,
  )!;

const point = (type: string, target: HTMLElement, x = 150) =>
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: 300,
      isPrimary: true,
      pointerId: 1,
      pointerType: "touch",
    }),
  );
/** Finger or mouse button down on a button now, up after \`held\` ms. */
const press = (target: HTMLElement, held = 80) =>
  actRun(() => {
    point("pointerdown", target);
    clock += held;
    point("pointerup", target);
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
const key = (name: string) =>
  actRun(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

/** The button that says yes, or sends the choice that is picked. */
const yes = (store: InstanceType<typeof DecisionStackStore>) => {
  const { choices, suggestedChoiceId, yesLabel } = store.getSnapshot().current!;
  return press(button(choices.find(({ id }) => id === suggestedChoiceId)?.label ?? yesLabel));
};
const laterOpen = () => chat().includes("In a week");

const title = () => card().querySelector("h2")?.textContent ?? "";
const chat = () => card().textContent ?? "";

async function open(scenario: "stack" | "approvals" | "answered-elsewhere") {
  const fixture = createDecisionCardsFixture({ scenario, pictures: {} });
  const context = {
    client: fixture.client,
    clientConfig: { voiceInput: { available: false }, mcpServers: [] },
    accessContext: {
      subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: DECISION_CARDS_FIXTURE_WORKSPACES,
  } as unknown as AppContextValue;
  const store = new DecisionStackStore({
    client: fixture.client,
    subjectId: DECISION_CARDS_FIXTURE_SUBJECT,
  });
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <DecisionDeck store={store} subjectId={DECISION_CARDS_FIXTURE_SUBJECT} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  await actRun(() => store.start());
  await until(() => card() !== null);
  close = async () => {
    store.stop();
    await view.unmount();
  };
  return { store, ...fixture };
}

test("a double press sends one of two emails, and the second card stays as it was", async () => {
  const { store, chatAnswers } = await open("approvals");
  const waiting = () => store.getSnapshot().waiting.map((each) => each.id);
  await until(() => button("Send email") !== undefined);
  clock += IN_PLACE;
  await press(button("Send email"));
  const came = clock;
  expect(waiting()).toEqual(["approval-2", "merge"]);
  await until(() => chat().includes("Offer for the cabin") && button("Send email") !== undefined);
  // The second half of a double press, and one that began a moment too early.
  clock = came + 100;
  await press(button("Send email"));
  clock = came + IN_PLACE - 1;
  await press(button("Send email"), 400);
  expect(waiting()).toEqual(["approval-2", "merge"]);
  // It doesn't look switched off: the button is as it always is.
  expect((button("Send email") as HTMLButtonElement).disabled).toBe(false);
  await actRun(() => store.flush());
  await until(() => chatAnswers.length === 1);
  await press(button("Send email"));
  expect(waiting()).toEqual(["merge"]);
  await actRun(() => store.flush());
  await until(() => chatAnswers.length === 2);
});

test("a key or a swipe that comes too early does nothing, and counts a moment later", async () => {
  const { store, answers } = await open("stack");
  const swipe = async () => {
    await actRun(() => point("pointerdown", card()));
    for (const x of [200, 260, 320, 360]) {
      await pass(20);
      await actRun(() => point("pointermove", card(), x));
    }
    await pass(200);
    await actRun(() => point("pointerup", card(), 360));
  };
  clock += IN_PLACE;
  const [first, second, third] = store.getSnapshot().waiting.map((each) => each.title);
  await yes(store);
  expect(title()).toBe(second!);
  await key("l");
  clock += IN_PLACE - 1;
  await key("l");
  expect(laterOpen()).toBe(false);
  await swipe();
  expect(title()).toBe(second!);
  expect(store.getSnapshot().undoable?.asked.title).toBe(first!);
  // Undo is no answer to the card: it works at once.
  await key("u");
  expect(title()).toBe(first!);
  clock += IN_PLACE;
  await key("l");
  expect(laterOpen()).toBe(true);
  await key("Escape");
  await yes(store);
  clock += IN_PLACE;
  await swipe();
  expect(title()).toBe(third!);
  await actRun(() => store.flush());
  await until(() => answers.length === 2);
});

test("a card the agent has just changed takes no press meant for the one before", async () => {
  const { store, change } = await open("stack");
  clock += IN_PLACE;
  const id = store.getSnapshot().current!.id;
  await actRun(async () => {
    change(id, { yesLabel: "Delete it" });
    await store.refresh();
  });
  await press(button("Delete it"));
  expect(store.getSnapshot().undoable).toBeNull();
  clock += IN_PLACE;
  await press(button("Delete it"));
  expect(store.getSnapshot().undoable?.cardId).toBe(id);
});

test("on a short screen the page scrolls to the card under a notice, and a key brings it there first", async () => {
  // The notice takes 230 pixels of 540, so the card reaches past the end.
  const heights = { clientHeight: 540, offsetHeight: 230, scrollHeight: 590 };
  const before = Object.keys(heights).map(
    (name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const,
  );
  for (const [name, value] of Object.entries(heights)) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value });
  }
  try {
    const { store } = await open("answered-elsewhere");
    clock += IN_PLACE;
    await yes(store);
    await actRun(() => store.flush());
    await until(() => document.querySelector("section[data-lost-answer]") !== null);
    const page = card().parentElement!.parentElement!;
    expect(page.dataset.scrolls).toBe("");
    expect(page.scrollTop).toBe(0);
    clock += IN_PLACE;
    await key("l");
    expect(page.scrollTop).toBe(590);
    expect(laterOpen()).toBe(false);
    // The second half of a double press does nothing to it either.
    clock += IN_PLACE - 1;
    await key("l");
    expect(laterOpen()).toBe(false);
    clock += 1;
    await key("l");
    expect(laterOpen()).toBe(true);
    await key("Escape");

    const closeNotice = [
      ...document.querySelectorAll<HTMLElement>("section[data-lost-answer] button"),
    ].find((each) => each.textContent === "Close")!;
    await press(closeNotice);
    await until(() => page.dataset.scrolls === undefined);
  } finally {
    for (const [name, descriptor] of before) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  }
});

test("a double press on Close puts away one of two notices, and the next stays to be read", async () => {
  const { store } = await open("answered-elsewhere");
  for (const count of [1, 2]) {
    clock += IN_PLACE;
    await yes(store);
    await actRun(() => store.flush());
    await until(() => store.getSnapshot().lost.length === count);
  }
  const next = store.getSnapshot().lost[1]!;
  const closeNotice = () =>
    [...document.querySelectorAll<HTMLElement>("section[data-lost-answer] button")].find(
      (each) => each.textContent === "Close",
    )!;
  clock += DECISION_CARD_IN_PLACE_MS;
  await press(closeNotice());
  expect(store.getSnapshot().lost).toEqual([next]);
  await press(closeNotice(), 300);
  expect(store.getSnapshot().lost).toEqual([next]);
  expect(document.querySelector("section[data-lost-answer]")!.textContent).toContain(
    next.asked.title,
  );
  clock += DECISION_CARD_IN_PLACE_MS;
  await press(closeNotice());
  expect(store.getSnapshot().lost).toEqual([]);
});
