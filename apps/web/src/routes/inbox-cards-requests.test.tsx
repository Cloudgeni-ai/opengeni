// Questions and approvals in the stack: the deck with its real store, forms and
// buttons over the sample server, which settles them as their chats would.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import type { DecisionCardsFixtureScenario } from "@opengeni/react/testing/decision-cards";
import {
  choicesOnScreen,
  pressCardsAtOnce,
} from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
pressCardsAtOnce();
choicesOnScreen();
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { DecisionDeck } = await import("@opengeni/react/app/components/decision-cards/deck");
const { DecisionStackStore, decisionCardPriority } =
  await import("@opengeni/react/decision-cards-model");
const {
  createDecisionCardsFixture,
  DECISION_CARDS_FIXTURE_SUBJECT,
  DECISION_CARDS_FIXTURE_WORKSPACES,
} = await import("@opengeni/react/testing/decision-cards");
await import("../navigation-host");
const { clearToolReviewDrafts } =
  await import("../../../../packages/react/src/tool-review-edit-model");
const { clearUnsentToolReviews } =
  await import("../../../../packages/react/src/tool-review-unsent-model");

const animate = Element.prototype.animate;
beforeEach(() => {
  localStorage.clear();
  clearToolReviewDrafts();
  clearUnsentToolReviews();
  Element.prototype.animate = function () {
    const play = { onfinish: null as null | (() => void), cancel: () => undefined };
    queueMicrotask(() => play.onfinish?.());
    return play as unknown as Animation;
  };
});
let close: (() => Promise<void>) | null = null;
const bring = HTMLElement.prototype.scrollIntoView;
afterEach(async () => {
  await close?.();
  close = null;
  Element.prototype.animate = animate;
  HTMLElement.prototype.scrollIntoView = bring;
});

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function until(what: () => boolean) {
  for (let tries = 0; tries < 400 && !what(); tries += 1) await pass(25);
  expect(what()).toBe(true);
}

const page = () => document.querySelector<HTMLElement>("[data-decision-deck]")!;
const card = () =>
  document.querySelector<HTMLElement>('[data-decision-card][data-mode="current"]')!;
const heading = () => card()?.querySelector("h2, h3")?.textContent ?? null;

const named = (label: string) =>
  [...document.querySelectorAll<HTMLElement>("button, [role=menuitemradio]")].filter(
    (each) =>
      !each.closest("[inert]") &&
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === label,
  );
/** On screen, and not hidden behind the panel that took its place. */
const offers = (label: string) =>
  named(label).some(
    (each) =>
      !(card()?.dataset.panel === "true" && each.closest("[data-human-input-request], article")),
  );
const press = async (label: string) => {
  await until(() => named(label).length > 0);
  await actRun(() => named(label)[0]!.click());
};

const key = (name: string) =>
  actRun(() => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
  });

/** A number and its word never part at the end of a line. */
const waitingCount = (count: number) => `${count}\u00a0cards are waiting. Show all cards`;

const words = () => document.querySelector<HTMLTextAreaElement>("[data-decision-card] textarea");
const write = (value: string) =>
  actRun(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      words(),
      value,
    );
    // React loaded before this page existed, so it reads the field at a key.
    words()!.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });

const pick = async (label: string) => {
  const choice = () =>
    [...card().querySelectorAll("label")].find((each) => each.textContent?.includes(label));
  await until(() => choice() !== undefined);
  await actRun(() => choice()!.querySelector("input")!.click());
};

async function open(
  scenario: DecisionCardsFixtureScenario,
  prepare?: (client: ReturnType<typeof createDecisionCardsFixture>["client"]) => void,
) {
  const fixture = createDecisionCardsFixture({
    scenario,
    pictures: { "usage-a": "a.webp", "usage-b": "b.webp" },
  });
  prepare?.(fixture.client);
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
  return { ...fixture, store };
}

const APPROVE = "Send email";
const DONT_ASK_AGAIN = "Allow, and don't ask again in this chat";
const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";

test("a question is answered on its card, and its chat gets the answer", async () => {
  const { chatAnswers, answers } = await open("question");
  await until(() => named("Send answer").length > 0);
  const send = () => named("Send answer")[0] as HTMLButtonElement;
  // Nothing is picked or written, so there is nothing to send.
  expect(send().disabled).toBe(true);
  await pick("The small one");
  expect(send().disabled).toBe(false);
  await press("Send answer");
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain("You: The small one");
  expect(chatAnswers).toEqual([]);
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({ outcome: "answered" });
  expect(answers).toEqual([]);
});

test("where several may be picked and none has to be, none of them is an answer too", async () => {
  const { chatAnswers } = await open("several");
  await until(() => named("None of these").length > 0);
  await pick("Search");
  expect(named("None of these")).toEqual([]);
  expect((named("Send answer")[0] as HTMLButtonElement).disabled).toBe(false);
  await pick("Search");
  await press("None of these");
  await until(() => page().textContent!.includes("You: None of these"));
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toEqual({ outcome: "answered", answers: [] });
});

test("a choice's whole text stands on its card, and picking it moves nothing but the rows", async () => {
  await open("texts");
  await until(() => card().querySelector("[data-human-input-preview]") !== null);
  const previews = [...card().querySelectorAll<HTMLElement>("[data-human-input-preview]")];
  expect(previews).toHaveLength(3);
  expect(previews[2]!.textContent).toEndWith("See you soon,\nThe board");
  for (const each of previews) expect(each.className).not.toMatch(/max-h|overflow-(auto|y)/);
  // A browser scrolls to a hidden radio that takes the focus. The nearest box it is placed
  // against has to be the one that scrolls, or the card itself jumps and its buttons with it.
  for (const radio of card().querySelectorAll<HTMLElement>("input[type=radio]")) {
    expect(radio.closest("[class~=relative]")?.className).toContain("overflow-y-auto");
  }
  // Scrolled, what is gone above ends at a line under the chat's name.
  const asked = card().querySelector<HTMLElement>("[data-human-input-request]")!;
  const line = () => asked.parentElement!.className.includes("border-og-border");
  expect(line()).toBe(false);
  await actRun(() => {
    asked.scrollTop = 40;
    asked.dispatchEvent(new Event("scroll"));
  });
  expect(line()).toBe(true);
});

test("the next question begins at its top, and says again that it goes on", async () => {
  const sizes = { scrollHeight: 900, clientHeight: 400 };
  const names = ["scrollHeight", "clientHeight"] as const;
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
  const scrolls = HTMLElement.prototype.scrollIntoView;
  const scrolledTo: Element[] = [];
  HTMLElement.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push(this);
  };
  for (const name of names) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: Element) {
        return this.matches("[data-human-input-request]") ? sizes[name] : 0;
      },
    });
  }
  try {
    await open("questions");
    const asked = () => card().querySelector<HTMLElement>("[data-human-input-request]")!;
    const line = () => card().querySelector("[data-decision-more-line]");
    await until(() => line() !== null);
    expect(line()!.textContent).toBe("More below");
    await actRun(() => {
      asked().scrollTop = 500;
      asked().dispatchEvent(new Event("scroll"));
    });
    expect(line()).toBeNull();
    await pick("On Monday");
    await press("Next");
    // As tall as the one before.
    await until(() => line() !== null);
    expect(card().textContent).toContain("Who should get it?");
    expect(asked().scrollTop).toBe(0);
    // Its field has the focus, and its title is still in view.
    await until(() => asked().contains(document.activeElement));
    expect(scrolledTo).toEqual([]);
  } finally {
    HTMLElement.prototype.scrollIntoView = scrolls;
    names.forEach((name, index) => {
      if (saved[index]) Object.defineProperty(HTMLElement.prototype, name, saved[index]);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    });
  }
});

test("Undo brings the question back as it was, and nothing is sent", async () => {
  const { chatAnswers, store } = await open("question");
  await pick("The large one");
  await press("Send answer");
  await until(() => heading() === MERGE);
  await press("Undo");
  await until(() => heading() !== MERGE);
  await until(() => named("Send answer").length > 0);
  expect(store.getSnapshot().undoable).toBeNull();
  expect(card().querySelector("input:checked")?.closest("label")?.textContent).toContain(
    "The large one",
  );
  expect(chatAnswers).toEqual([]);
});

test("the agent may decide a question, from under its own buttons", async () => {
  const { chatAnswers } = await open("question");
  await press("Let the agent decide");
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({ outcome: "skipped", agentDecides: true });
});

test("an approval is given with its button only, never with a key or a swipe", async () => {
  const { chatAnswers, store } = await open("approval");
  await until(() => offers(APPROVE));
  const before = heading();
  for (const name of ["ArrowRight", "ArrowLeft", "Enter", "y", "1"]) await key(name);
  const point = (type: string, x: number) =>
    actRun(() => {
      card().dispatchEvent(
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
    });
  await point("pointerdown", 40);
  for (const x of [120, 220, 320]) await point("pointermove", x);
  await pass(200);
  await point("pointerup", 320);
  await pass(50);
  expect(heading()).toBe(before);
  expect(store.getSnapshot().undoable).toBeNull();

  // Full access in the workspace doesn't cover sending an email.
  expect(offers(DONT_ASK_AGAIN)).toBe(false);
  await press(APPROVE);
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain(`You: ${APPROVE}`);
  expect(chatAnswers).toEqual([]);
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({ decision: "approve" });
});

test("allowing without being asked again gives the chat access with the approval, and Undo leaves neither", async () => {
  const { accessGiven, chatAnswers, store } = await open("changes");
  await until(() => offers(DONT_ASK_AGAIN));
  const first = store.getSnapshot().current!.id;
  for (const name of ["ArrowRight", "ArrowLeft", "Enter", "y", "1"]) await key(name);
  expect(store.getSnapshot().undoable).toBeNull();

  await press(DONT_ASK_AGAIN);
  await until(() => store.getSnapshot().current?.id !== first && offers("Allow"));
  expect(page().textContent).toContain(`You: ${DONT_ASK_AGAIN}`);
  // The same chat's next card doesn't ask what was just answered.
  expect(offers(DONT_ASK_AGAIN)).toBe(false);
  await press("Undo");
  await until(() => store.getSnapshot().current?.id === first && offers(DONT_ASK_AGAIN));
  await pass(5_500);
  expect([accessGiven(), chatAnswers]).toEqual([false, []]);

  await press(DONT_ASK_AGAIN);
  await until(() => chatAnswers.length === 1);
  expect(accessGiven()).toBe(true);
  expect(chatAnswers[0]).toMatchObject({ decision: "approve" });
}, 20_000);

test("a Skill change shows what it changes, and one press saves it", async () => {
  const { chatAnswers, skillDecisions } = await open("skill", (client) => {
    const read = client.readWorkspaceSkill;
    client.readWorkspaceSkill = async (...skill) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return await read(...skill);
    };
  });
  await until(() => named("Save").length > 0);
  expect(heading()).toBe("Save the changes to “write-to-members”?");
  // Not before its files have been read; no is always possible.
  expect((named("Save")[0] as HTMLButtonElement).disabled).toBe(true);
  expect((named("Don't save")[0] as HTMLButtonElement).disabled).toBe(false);
  await until(() => !(named("Save")[0] as HTMLButtonElement).disabled);
  expect(card().textContent).toContain("Keep it under 120 words. Many read it on a phone.");
  expect(card().textContent).toContain("Keep it under 200 words.");
  expect(card().querySelectorAll('input[type="radio"]').length).toBe(0);
  await press("Save");
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain("You: Save");
  expect(skillDecisions).toEqual([]);
  await until(() => skillDecisions.length === 1);
  expect(skillDecisions[0]).toMatchObject({ save: true, revisionId: "skill-next" });
  expect(chatAnswers).toEqual([]);
});

test("a Skill change is declined with its button, never saved with a key", async () => {
  const { skillDecisions, store } = await open("skill-organization");
  await until(() => named("Save").length > 0 && !(named("Save")[0] as HTMLButtonElement).disabled);
  expect(card().textContent).toContain("This changes the Skill for the whole organization.");
  for (const name of ["ArrowRight", "Enter", "y", "1"]) await key(name);
  expect(store.getSnapshot().undoable).toBeNull();
  await press("Don't save");
  await until(() => skillDecisions.length === 1);
  expect(skillDecisions[0]).toMatchObject({ save: false, revisionId: "skill-organization-next" });
});

test("words begun on an approval stand where its buttons were, until sent or thrown away", async () => {
  const { chatAnswers } = await open("approval");
  await until(() => offers(APPROVE));
  await press("Say what to change");
  await until(() => words() !== null);
  await write("Ask for three months.");
  await key("Escape");
  expect(words()?.value).toBe("Ask for three months.");
  expect(offers(APPROVE)).toBe(false);

  await press("Discard");
  await until(() => offers(APPROVE));
  expect(words()).toBeNull();

  await press("Say what to change");
  await until(() => words() !== null);
  await write("Ask for three months.");
  await press("Send");
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain("You: Declined. Ask for three months.");
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({ decision: "reject", message: "Ask for three months." });
});

/** The email's own text, open to be changed. */
const message = () => [...card().querySelectorAll("textarea")].at(-1)!;
const rewrite = (value: string) =>
  actRun(() => {
    message().focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      message(),
      value,
    );
    message().dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });
/** Changed in the card, and Send pressed. */
const sendChanged = async (value: string) => {
  await until(() => offers("Edit"));
  await press("Edit");
  await until(() => offers("Done"));
  await rewrite(value);
  await press(APPROVE);
};
const MINE = "Hi Ida,\n\nThree months, please. {{secret:Example/token}}\n\nIngrid ";

test("an email changed on its card goes out as the person wrote it, after the time to undo", async () => {
  const { chatAnswers } = await open("approval");
  await sendChanged(MINE);
  await until(() => heading() === MERGE);
  expect(chatAnswers).toEqual([]);
  await press("Undo");
  // It waits again with their version, which nobody has sent.
  await until(() => offers(APPROVE));
  await until(() => card().textContent!.includes("You changed this email"));
  expect(card().textContent).toContain("Three months, please.");

  await press(APPROVE);
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({
    decision: "approve",
    edits: { actionDigest: "digest", fields: { body: [{ text: MINE }] } },
  });
  await pass(600);
  expect(chatAnswers).toHaveLength(1);
  expect(page().textContent).not.toContain("wasn't sent");
});

test("access allowed since the card was read isn't asked for again, and the person's version is what goes out", async () => {
  let allowed = false;
  const { chatAnswers } = await open("approval", (client) => {
    const read = client.getToolActionReview.bind(client);
    client.getToolActionReview = async (...asked) => ({
      ...(await read(...asked)),
      ...(allowed
        ? {}
        : {
            accessNeeded: {
              connectionId: "connection-1",
              providerDomain: "gmail.googleapis.com",
              scopes: ["https://www.googleapis.com/auth/gmail.compose"],
              consent: "Google" as const,
              product: "Gmail",
              capability: "",
            },
          }),
    });
  });
  await until(() => offers("Edit"));
  // Said before the press, since it opens the chat instead of sending, and beside the
  // buttons, where a long email can't push it out of sight.
  expect(card().querySelector("footer [data-og-review-notice]")!.textContent).toBe(
    "Google must allow Opengeni to write and send email from your Gmail first. “Send email” opens the chat, where you allow it.",
  );
  allowed = true;
  await sendChanged(MINE);
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({
    decision: "approve",
    edits: { actionDigest: "digest", fields: { body: [{ text: MINE }] } },
  });
});

test("a key, another card and a read leave what the person is changing alone", async () => {
  const { store } = await open("approval");
  await until(() => offers("Edit"));
  await press("Edit");
  await until(() => offers("Done"));
  await rewrite(MINE);
  await actRun(() => {
    message().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  const mail = store.getSnapshot().current!.id;
  await actRun(() => store.refresh());
  await actRun(() => store.show("merge"));
  await until(() => heading() === MERGE);
  await actRun(() => store.show(mail));
  await until(() => card().textContent!.includes("You changed this email"));
  expect(card().textContent + (message()?.value ?? "")).toContain("Three months, please.");
});

test("approved elsewhere first: the person hears once that their version wasn't sent", async () => {
  await open("email-elsewhere");
  await sendChanged(MINE);
  await until(() => page().textContent!.includes("Your version of this email wasn't sent"));
  expect(page().textContent).toContain("The agent's version was approved first.");
  expect(page().textContent).not.toContain("Your answer wasn't used");
  expect(heading()).toBe(MERGE);
  await press("Dismiss");
  await until(() => named("Dismiss").length === 0);
});

test("a teammate's own version was approved first: the agent's doesn't count as sent", async () => {
  const { chatAnswers } = await open("email-edited-elsewhere");
  await until(() => offers(APPROVE));
  await press(APPROVE);
  await until(() => page().textContent!.includes("Your answer wasn't used"));
  expect(page().textContent).toContain("Another version of it was approved first.");
  expect(heading()).toBe(MERGE);
  expect(chatAnswers).toEqual([]);
});

test("a teammate's own version was approved first: the person's doesn't count either", async () => {
  await open("email-edited-elsewhere");
  await sendChanged(MINE);
  await until(() => page().textContent!.includes("Your version of this email wasn't sent"));
  expect(page().textContent).toContain("Another version was approved first.");
  expect(page().textContent).not.toContain("Your answer wasn't used");
});

test("the agent changed the email first: it waits again and offers the person's version", async () => {
  const { chatAnswers, store } = await open("email-changed");
  const mail = store.getSnapshot().current!.id;
  await sendChanged(MINE);
  await until(() => page().textContent!.includes("Your answer wasn't used"));
  expect(page().textContent).toContain("Three months, please.");
  expect(chatAnswers).toEqual([]);
  await actRun(() => store.show(mail));
  await until(() => card().textContent!.includes("You changed an earlier version of this email"));
  await press("Use my changes");
  await until(() => card().textContent!.includes("Three months, please."));
  await press(APPROVE);
  await until(() => chatAnswers.length === 1);
  expect(chatAnswers[0]).toMatchObject({
    edits: { actionDigest: "digest-2", fields: { body: [{ text: MINE }] } },
  });
});

test("one workspace alone, and back to all of them", async () => {
  const { store } = await open("everything");
  const all = store.getSnapshot().waiting.length;
  await actRun(() => store.only(DECISION_CARDS_FIXTURE_WORKSPACES[1]!.id));
  const { elsewhere, waiting } = store.getSnapshot();

  expect(waiting.length + elsewhere).toBe(all);
  expect(waiting.length).toBeLessThan(all);
  const menu = [...document.querySelectorAll<HTMLElement>("button")].find((each) =>
    each.getAttribute("aria-label")?.startsWith("Workspace: "),
  )!;
  await actRun(() => {
    menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await press(`All workspaces${all}`);
  expect(store.getSnapshot()).toMatchObject({ only: null, elsewhere: 0 });
});

test("what was answered before the app opened is under Earlier, in the words of the answer", async () => {
  const { store } = await open("everything");
  await press(waitingCount(store.getSnapshot().waiting.length));
  await until(() => document.body.textContent!.includes("Which room should I book"));
  const text = document.body.textContent!;
  expect(text.slice(text.lastIndexOf("Earlier"))).toMatch(
    /Send email to Jonas Lie: Offer for the garage.*You: Approved.*Which room should I book.*You: The garden room, 24 people, with a table for the cake/,
  );
});

test("the person's own priority moves a card, and it stays on screen", async () => {
  const { store } = await open("everything");
  const moved = store.getSnapshot().waiting.find((each) => each.priorityReason)!;
  await actRun(() => store.show(moved.id));
  await until(() => heading() === moved.title);
  const level = () => card().querySelector<HTMLElement>('[aria-label^="Priority: "]')!;
  await actRun(() => {
    level().focus();
    level().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  // The agent that moved it said why.
  await until(() => document.querySelector("[role=menu]") !== null);
  expect(document.querySelector("[role=menu]")!.textContent).toContain(
    `Moved by an agent: ${moved.priorityReason!.because}`,
  );
  await press("Good to know1");
  await until(() => level()?.getAttribute("aria-label") === "Priority: Good to know");
  expect(heading()).toBe(moved.title);
  await until(() => document.querySelector("[role=menu]") === null);
  // Now among the last, with the person's own level and no agent's reason.
  const { waiting } = store.getSnapshot();
  const at = waiting.findIndex((each) => each.id === moved.id);
  expect(waiting[at]).toMatchObject({ priority: 1, priorityReason: null });
  expect(waiting.slice(0, at).every((each) => decisionCardPriority(each) > 1)).toBe(true);
});

test("something pressing is told about without taking the screen", async () => {
  const { postOnTop, store } = await open("everything");
  const before = heading();
  await actRun(async () => {
    postOnTop();
    await store.refresh();
  });
  const title = "Give the customer who waited two days their money back?";
  expect(heading()).toBe(before);
  expect(page().textContent).toContain(title);
  const line = [...document.querySelectorAll<HTMLElement>("button")].find((each) =>
    each.textContent?.includes(title),
  )!;
  await actRun(() => line.click());
  await until(() => heading() === title);
});

test("what an agent went on without can still be changed, or left as it is", async () => {
  const { answers, store } = await open("assumed");
  const { settled } = store.getSnapshot();
  const chosen = settled.find((each) => each.state === "assumed")!;
  await actRun(() => store.change(chosen));
  await until(() => heading() === chosen.title);
  expect(card().textContent).toContain(chosen.assumed!.pick);
  expect(card().textContent).toContain(`Why: ${chosen.assumed!.because}`);
  await press("Leave it");
  await until(() => heading() === MERGE);
  expect(answers).toEqual([]);

  await actRun(() => store.change(chosen));
  await until(() => heading() === chosen.title);
  await pick("Session");
  await press("Session");
  await until(() => heading() === MERGE);
  await until(() => answers.length === 1);
  const session = chosen.choices.find((each) => each.label === "Session")!;
  expect(answers[0]).toMatchObject({ answer: "choice", choiceId: session.id });
});

test("what an agent answered for them stands apart, and one press takes it back", async () => {
  const { store } = await open("answered-for-you");
  const renew = "Renew nordfjell.com for two years instead of one?";
  await press(waitingCount(8));
  const list = () => document.querySelector('[role="dialog"]')!;
  await until(() => list().textContent!.includes("Answered for you"));
  expect(list().textContent).toContain("Two years. Do that with all of them");
  await press(`Take back, ${renew}`);
  // It is on screen again, and says what became of the answer.
  await until(() => heading() === renew);
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(card().textContent).toContain("You took back “Two years. Do that with all of them”");
  expect(store.getSnapshot().forYou.map((each) => each.id)).toEqual(["lunch"]);
});

test("an agent that answered anew just before is told, and that can be taken back too", async () => {
  await open("answered-anew");
  const renew = "Renew nordfjell.com for two years instead of one?";
  await press(waitingCount(8));
  await until(() => document.querySelector('[role="dialog"]') !== null);
  await press(`Take back, ${renew}`);
  await until(() => document.body.textContent!.includes(`${renew}Answered for you: One year`));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(offers("Take back")).toBe(true);
  expect(document.body.textContent).not.toContain("Check your connection");
});

test("an answer given while they read the card is told, with a way to take it back", async () => {
  const { answerForThem, setOnline, store } = await open("one");
  await actRun(async () => {
    answerForThem("merge");
    await store.refresh();
  });
  const told = "Answered for you: Merge";
  await until(() => document.body.textContent!.includes(`${MERGE}${told}`));
  setOnline(false);
  await press("Take back");
  // It says that it didn't work, and can be tried again.
  await until(() => document.body.textContent!.includes("Couldn't take it back"));
  setOnline(true);
  await press("Take back");
  await until(() => heading() === MERGE);
  expect(offers("Take back")).toBe(false);
  expect(card().textContent).toContain("You took back “Merge");
});

// The draft on a card of the agent's own: changed in the same editor as an email.
const SEND = "Send it";
const DRAFT_TO = "Ida Berg, Nordlys Hosting";
const DRAFT_SUBJECT = "Re: Offer for next year";
const OWN = "Hi Ida,\n\nThree months, please.\n\nIngrid";
const changeDraft = async (value: string) => {
  await until(() => offers("Edit"));
  await press("Edit");
  await until(() => offers("Done"));
  await rewrite(value);
};

test("a card's draft goes out as the person wrote it, after the time to undo", async () => {
  const { answers, store } = await open("draft");
  await changeDraft(OWN);
  await press("Done");
  await until(() => card().textContent!.includes("You changed this text."));
  expect(card().textContent).toContain("Three months, please.");
  expect(card().textContent).not.toContain("from six months to three");

  await press(SEND);
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain("You: Send it. With your changes to the text");
  await press("Undo");
  await until(() => offers(SEND));
  expect(card().textContent).toContain("Three months, please.");
  expect(answers).toEqual([]);

  await press(SEND);
  await until(() => answers.length === 1);
  expect(answers[0]).toMatchObject({
    answer: "yes",
    revision: 1,
    draft: { to: DRAFT_TO, subject: DRAFT_SUBJECT, text: OWN },
  });
  // Looking back, it says what they approved, not what the agent wrote first.
  await until(() => store.getSnapshot().withAgents.some((each) => each.answers.at(-1)?.draft));
  await press("1 card is waiting. Show all cards".replace("1 card", "1\u00a0card"));
  await until(() => document.body.textContent!.includes("Changed to:"));
  expect(document.body.textContent).toContain("Three months, please.");
});

test("a changed draft on a card with choices goes with the choice, also one not to send", async () => {
  const { answers } = await open("draft-choices");
  await changeDraft(OWN);
  await press("Done");
  const line = "You changed this text. Your version goes with your answer.";
  await until(() => card().textContent!.includes(line));
  expect(card().textContent).not.toContain("when you say yes");
  await pick("Don't send it");
  // Picked, then sent with the button that names it.
  await press("Don't send it");
  await until(() => answers.length === 1);
  expect(answers[0]).toMatchObject({ answer: "choice", choiceId: "no", draft: { text: OWN } });
});

test("a card's draft that isn't changed goes with a yes as before", async () => {
  const { answers } = await open("draft");
  await until(() => offers("Edit"));
  await press("Edit");
  await until(() => offers("Done"));
  await press(SEND);
  await until(() => heading() === MERGE);
  expect(page().textContent).toContain("You: Send it");
  expect(page().textContent).not.toContain("With your changes");
  await until(() => answers.length === 1);
  expect(answers[0]).not.toHaveProperty("draft");
});

test("Undo my changes brings the agent's text back", async () => {
  const { answers } = await open("draft");
  await changeDraft(OWN);
  await press("Undo my changes");
  await until(() => !card().textContent!.includes("You changed this text."));
  if (offers("Done")) await press("Done");
  await until(() => card().textContent!.includes("from six months to three"));
  await press(SEND);
  await until(() => answers.length === 1);
  expect(answers[0]).not.toHaveProperty("draft");
});

test("another card, a read and Escape leave a changed draft alone", async () => {
  const { store } = await open("draft");
  await changeDraft(OWN);
  await actRun(() => {
    message().dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await until(() => offers("Edit"));
  // The keys still work the stack.
  expect(document.activeElement?.closest("[data-decision-deck]")).not.toBeNull();
  await actRun(() => store.refresh());
  await actRun(() => store.show("merge"));
  await until(() => heading() === MERGE);
  await actRun(() => store.show("email"));
  await until(() => card().textContent!.includes("You changed this text."));
  expect(card().textContent).toContain("Three months, please.");
});

test("a very long draft is changed and sent whole, and an empty one isn't sent", async () => {
  const shown: (string | null)[] = [];
  HTMLElement.prototype.scrollIntoView = function (this: Element) {
    shown.push(this.textContent);
  };
  const { answers } = await open("draft-long");
  await until(() => offers("Edit"));
  await press("Edit");
  await until(() => offers("Done"));
  const before = message().value;
  expect(before.length).toBeGreaterThan(4_000);
  await rewrite("  \n ");
  await press(SEND);
  await until(() => card().textContent!.includes("Write something, or undo your changes."));
  // The field alone may show: the reason is brought into view under it.
  expect(shown).toContain("Write something, or undo your changes.");
  expect(answers).toEqual([]);
  await rewrite(`${before}\n\nIngrid`);
  await press(SEND);
  await until(() => answers.length === 1);
  expect(answers[0]!.draft!.text).toBe(`${before}\n\nIngrid`);
});

test("the agent replaced the card first: it waits again and offers the person's version", async () => {
  const { answers, store } = await open("draft-changed");
  await changeDraft(OWN);
  await press(SEND);
  await until(() => page().textContent!.includes("Your answer wasn't used"));
  expect(page().textContent).toContain("Three months, please.");
  expect(answers).toEqual([]);
  await actRun(() => store.show("email"));
  await until(() => card().textContent!.includes("The agent changed this after you did."));
  expect(card().textContent).toContain("Three months from March works for us.");
  await press("Use my changes");
  await until(() => card().textContent!.includes("You changed this text."));
  await press(SEND);
  await until(() => answers.length === 1);
  expect(answers[0]).toMatchObject({ revision: 2, draft: { text: OWN } });
});

test("an older server's draft is only to be read", async () => {
  const { answers } = await open("draft", (client) => {
    const list = client.listDecisionCards.bind(client);
    client.listDecisionCards = async (...asked) => {
      const read = await list(...asked);
      return { ...read, cards: read.cards.map(({ draftEditable: _, ...each }) => each) };
    };
  });
  await until(() => offers(SEND));
  expect(card().textContent).toContain("from six months to three");
  expect(offers("Edit")).toBe(false);
  await press(SEND);
  await until(() => answers.length === 1);
});
