import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  FakeServer,
  fakePlatform,
  resumableCapability,
} from "../../../../packages/react/test/voice-input-fakes";
import {
  choicesOnScreen,
  pressCardsAtOnce,
} from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();
pressCardsAtOnce();
choicesOnScreen();

// The microphone and the recordings server; everything else is the real page.
const server = new FakeServer();
const { platform, recorders } = fakePlatform(server);
const actual = await import("@opengeni/sdk/recordings");
await mock.module("@opengeni/sdk/recordings", () => ({
  ...actual,
  browserRecorderPlatform: () => platform,
  OpenGeniRecordingsClient: function OpenGeniRecordingsClient() {
    return server.client;
  },
}));

const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxStoreFor } = await import("@opengeni/react/app/lib/inbox");
const { createDecisionCardsFixture, DECISION_CARDS_FIXTURE_SUBJECT } =
  await import("@opengeni/react/testing/decision-cards");
await import("../navigation-host");
const { InboxRoute } = await import("./inbox");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";

beforeEach(() => {
  localStorage.clear();
  // The cards are from other workspaces than the page's: inbox-cards-workspaces.test.tsx has that.
  localStorage.setItem(
    `opengeni:decision-cards:all-workspaces:${DECISION_CARDS_FIXTURE_SUBJECT}`,
    "1",
  );
  Element.prototype.animate = function () {
    const play = { onfinish: null as null | (() => void), cancel: () => undefined };
    queueMicrotask(() => play.onfinish?.());
    return play as unknown as Animation;
  };
});
afterAll(() => mock.restore());

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));

async function until(what: () => boolean) {
  for (let tries = 0; tries < 400 && !what(); tries += 1) await pass(25);
  expect(what()).toBe(true);
}

const current = () =>
  document.querySelector('[data-decision-card][data-mode="current"] h2')?.textContent ?? null;

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (each) =>
      !each.closest("[inert]") &&
      (each.getAttribute("aria-label") ?? each.textContent?.trim()) === label,
  );

const press = async (label: string) => {
  await until(() => button(label) !== undefined && !button(label)!.disabled);
  await actRun(() => button(label)!.click());
};

/** Opens the answer, also while its button shows the words begun on the card. */
const openWords = async () => {
  const opener = () =>
    [...document.querySelectorAll<HTMLButtonElement>("[data-write]")].find(
      (each) => !each.closest("[inert]"),
    );
  await until(() => opener() !== undefined);
  await actRun(() => opener()!.click());
};

const key = (name: string, target: EventTarget = document.body) =>
  actRun(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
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
    // React loaded before there was a page here, and then it listens to the keys.
    input().dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));
  });

/** The microphone is on: the recorder of the card on screen. */
async function speak() {
  const before = recorders.length;
  await press("Speak your answer");
  await until(() => recorders.length > before && button("Send")?.disabled === false);
  return recorders.at(-1)!;
}

const takes: string[] = [];

async function open() {
  takes.length = 0;
  server.client.takeDictation = async (_workspaceId, recordingId) => {
    takes.push(recordingId);
    server.recordings.delete(recordingId);
    return { taken: true };
  };
  const cards = createDecisionCardsFixture({
    pictures: { "usage-a": "a.webp", "usage-b": "b.webp" },
  });
  const context = {
    client: {
      ...cards.client,
      requestJson: async () => ({}),
      transcribeAudio: async () => ({ text: "", languages: [] }),
      listInbox: async () => ({ items: [], unreadCount: 0, needsYouCount: 0 }),
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { voiceInput: resumableCapability, mcpServers: [] },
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
  const router = createRouter({
    routeTree: createRootRoute({ component: () => <InboxRoute workspaceId={workspaceId} /> }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  await until(() => current() === MERGE);
  return {
    ...cards,
    ...view,
    /** The agent changes a card while it is on screen. */
    change: async (...change: Parameters<typeof cards.change>) => {
      cards.change(...change);
      await actRun(() => inboxStoreFor(context).cards!.store!.refresh());
    },
  };
}

const leavePage = () => actRun(() => window.dispatchEvent(new Event("pagehide")));

test("a spoken answer goes out with its recording, also after Undo", async () => {
  const view = await open();
  try {
    await press("Speak your answer");
    await press("Send");
    await until(() => current() !== MERGE);
    expect(takes).toHaveLength(1);
    // Undo puts the words back, and they are still the ones that were spoken.
    await press("Undo");
    await until(() => current() === MERGE);
    expect(view.answers).toEqual([]);
    await openWords();
    expect(input().value).toBe("hello voice");
    await key("Enter", input());
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({
      answer: "words",
      text: "hello voice",
      dictationRecordingIds: takes,
    });
  } finally {
    await view.unmount();
  }
}, 60_000);

test("the clock runs while you speak, and Enter sends", async () => {
  const view = await open();
  try {
    await speak();
    const time = () => document.querySelector('[role="timer"]')?.textContent;
    expect(time()).toBe("0:00");
    await until(() => time() === "0:01");
    expect(document.activeElement).toBe(button("Send")!);
  } finally {
    await view.unmount();
  }
}, 60_000);

test("spoken words left on a card keep their recording through Later and Undo", async () => {
  const view = await open();
  try {
    await press("Speak your answer");
    await press("Send");
    await until(() => current() !== MERGE);
    await press("Undo");
    await until(() => current() === MERGE);
    // Put away, and answered with a button, before they are sent after all.
    await press("Later");
    await until(() => document.body.textContent!.includes("In a week"));
    await actRun(() =>
      [...document.querySelectorAll("button")]
        .find((each) => each.textContent?.startsWith("In a week"))!
        .click(),
    );
    await press("Undo");
    await press("Merge");
    await press("Undo");
    await openWords();
    expect(input().value).toBe("hello voice");
    // They go with a button too, as the words that were spoken.
    await key("Escape", input());
    await press("Merge");
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({
      answer: "yes",
      text: "hello voice",
      dictationRecordingIds: takes,
    });
  } finally {
    await view.unmount();
  }
}, 60_000);

test("words spoken to a card the agent changed meanwhile stay on it, unsent", async () => {
  const view = await open();
  try {
    await speak();
    await view.change("merge", { yesLabel: "Merge without the test" });
    await press("Send");
    await until(() => view.container.textContent!.includes("The agent changed the card first"));
    expect(current()).toBe(MERGE);
    await leavePage();
    await pass(400);
    expect(view.answers).toEqual([]);
    // Read again and sent, they answer the card as it is now.
    if (!input()) await openWords();
    expect(input().value).toBe("hello voice");
    await key("Enter", input());
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({
      text: "hello voice",
      revision: 2,
      dictationRecordingIds: takes,
    });
  } finally {
    await view.unmount();
  }
}, 60_000);

test("Esc throws the recording away", async () => {
  const view = await open();
  try {
    const recorder = await speak();
    await key("Escape");
    await until(() => recorder.discarded);
    expect(button("Speak your answer")).toBeDefined();
    expect(current()).toBe(MERGE);
    await leavePage();
    await pass(400);
    expect(view.answers).toEqual([]);
  } finally {
    await view.unmount();
  }
}, 60_000);

test("the microphone goes off when another card comes up, and nothing is sent to it", async () => {
  const view = await open();
  try {
    const recorder = await speak();
    await view.change("merge", { state: "withdrawn" });
    expect(current()).not.toBe(MERGE);
    await until(() => recorder.stopped || recorder.discarded);
    await leavePage();
    await pass(400);
    expect(view.answers).toEqual([]);
    expect(takes).toEqual([]);
  } finally {
    await view.unmount();
  }
}, 60_000);

test("a recording whose words were erased doesn't go along with other words", async () => {
  const view = await open();
  try {
    await speak();
    await press("Send");
    await until(() => current() !== MERGE);
    await press("Undo");
    await openWords();
    expect(input().value).toBe("hello voice");
    await write("");
    await write("Not before Monday");
    await key("Enter", input());
    await leavePage();
    await until(() => view.answers.length === 1);
    expect(view.answers[0]).toMatchObject({ text: "Not before Monday" });
    expect(view.answers[0]).not.toHaveProperty("dictationRecordingIds");
  } finally {
    await view.unmount();
  }
}, 60_000);
