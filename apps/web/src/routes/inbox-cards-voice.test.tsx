import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  FakeServer,
  fakePlatform,
  resumableCapability,
} from "../../../../packages/react/test/voice-input-fakes";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

registerDom();

// The microphone and the recordings server; everything else is the real page.
const server = new FakeServer();
const { platform } = fakePlatform(server);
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
const { createDecisionCardsFixture, DECISION_CARDS_FIXTURE_SUBJECT } =
  await import("@opengeni/react/testing/decision-cards");
await import("../navigation-host");
const { InboxRoute } = await import("./inbox");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const MERGE = "Merge the fix for messages that vanish when a phone loses signal?";

beforeEach(() => {
  localStorage.clear();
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
  return { ...cards, ...view };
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
    await press("Say what you want");
    const input = document.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(input.value).toBe("hello voice");
    await actRun(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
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
