import { beforeEach, expect, test } from "bun:test";
import type { DecisionCardSettings } from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import {
  actRun,
  registerDom,
  renderComponent,
} from "../../../../../packages/react/test/render-hook";

registerDom();
const { AppContext } = await import("@opengeni/react/app/app-context");
const { useInbox } = await import("@opengeni/react/app/lib/inbox");
const { CardKeeperRow } = await import("./card-keeper-row");
const { DecisionCardsPreferenceRow } = await import("../../routes/workspace-settings");

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const otherWorkspaceId = "33333333-3333-4333-8333-333333333333";
const chief = { id: "c1", title: "Chief of staff" };
const release = { id: "c2", title: "Release agent" };
const old = { id: "c3", title: "An old chat" };

let settings: DecisionCardSettings;
let refuses: boolean;
let on: boolean;
let saved: unknown[];
let cardReads: number;

beforeEach(() => {
  document.body.replaceChildren();
  settings = { keeper: null };
  refuses = false;
  on = true;
  saved = [];
  cardReads = 0;
});

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** Each render is a person of its own, so nothing is remembered from the last. */
let people = 0;
function context(): AppContextValue {
  people += 1;
  return {
    client: {
      listDecisionCards: async () => {
        cardReads += 1;
        return { enabled: on, cards: [] };
      },
      listInbox: async () => ({ items: [], unreadCount: 0, needsYouCount: 0 }),
      getDecisionCardSettings: async () => settings,
      setDecisionCardSettings: async (_workspace: string, next: DecisionCardSettings) => {
        if (refuses) throw new Error("no");
        saved.push(next.keeper);
        return (settings = next);
      },
      getSession: async (_workspace: string, id: string) => {
        if (id === "gone") throw new Error("not found");
        return id === old.id ? old : chief;
      },
      listSessionPage: async (_workspace: string, query: { search?: string }) => {
        const all = query.search ? [chief, release, old] : [chief, release];
        const words = (query.search ?? "").toLowerCase();
        return {
          pinned: [],
          sessions: all.filter((chat) => chat.title.toLowerCase().includes(words)),
        };
      },
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { mcpServers: [] },
    accessContext: {
      mode: "managed",
      subjectId: `user:${people}`,
      defaultAccountId: accountId,
      defaultWorkspaceId: workspaceId,
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: [
      { id: workspaceId, accountId, name: "Personal", settings: { decisionCardsEnabled: on } },
      { id: otherWorkspaceId, accountId, name: "Projects", settings: {} },
    ],
    captureWorkspaceInvocation: () => ({}),
    ownsWorkspaceInvocation: () => true,
    updateWorkspaceSettings: async (_workspace: string, patch: Record<string, unknown>) => {
      saved.push(patch);
      on = patch.decisionCardsEnabled === true;
      return {};
    },
  } as unknown as AppContextValue;
}

/** The app's rail, which reads the Inbox and its cards for every page. */
function Rail() {
  useInbox();
  return null;
}

async function show(row: React.ReactNode, { rail = true } = {}) {
  const value = context();
  const view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={value}>
      {rail ? <Rail /> : null}
      {row}
    </AppContext.Provider>,
  );
  await pass(50);
  return view;
}

const picker = () => document.querySelector<HTMLButtonElement>('[data-slot="select-menu-trigger"]');
const options = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((each) =>
    each.textContent?.trim(),
  );
const choose = (label: string) =>
  actRun(() => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (each) => each.textContent?.trim() === label,
    );
    if (!option) throw new Error(`no option ${label}`);
    option.click();
  });

test("a person without decision cards isn't asked who keeps them", async () => {
  on = false;
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  expect(picker()).toBeNull();
});

test("settings opened on their own, without the rail, know the cards are on", async () => {
  await show(<CardKeeperRow workspaceId={workspaceId} />, { rail: false });
  expect(picker()?.textContent).toContain("Nobody");
  expect(cardReads).toBe(1);
});

test("the rail and a page beside it read the cards once between them", async () => {
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  expect(cardReads).toBe(1);
});

test("a chat can keep the person's cards in order, and be let go again", async () => {
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  expect(picker()?.textContent).toContain("Nobody");
  await actRun(() => picker()?.click());
  expect(options()).toEqual(["Nobody", chief.title, release.title]);
  await choose(chief.title);
  await pass(20);
  expect(saved).toEqual([{ workspaceId, sessionId: chief.id }]);
  expect(picker()?.textContent).toContain(chief.title);
  await actRun(() => picker()?.click());
  await choose("Nobody");
  await pass(20);
  expect(saved.at(-1)).toBeNull();
});

test("a keeper that isn't among the latest chats still shows by name", async () => {
  settings = { keeper: { workspaceId: otherWorkspaceId, sessionId: old.id } };
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  expect(picker()?.textContent).toContain(old.title);
});

test("a keeper the person can't open any more says so", async () => {
  settings = { keeper: { workspaceId, sessionId: "gone" } };
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  expect(picker()?.textContent).toContain("A chat you can't open");
});

test("a choice that wasn't saved goes back", async () => {
  settings = { keeper: { workspaceId, sessionId: release.id } };
  refuses = true;
  await show(<CardKeeperRow workspaceId={workspaceId} />);
  await actRun(() => picker()?.click());
  await choose(chief.title);
  await pass(20);
  expect(picker()?.textContent).toContain(release.title);
  expect(settings.keeper?.sessionId).toBe(release.id);
});

test("the workspace's switch turns cards on and refreshes the Inbox at once", async () => {
  on = false;
  await show(<DecisionCardsPreferenceRow workspaceId={workspaceId} canManage />);
  const before = cardReads;
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]');
  expect(toggle?.getAttribute("aria-checked")).toBe("false");
  await actRun(() => toggle?.click());
  await pass(20);
  expect(saved).toEqual([{ decisionCardsEnabled: true }]);
  expect(cardReads).toBeGreaterThan(before);
});

test("someone who can't change the workspace sees the switch, locked", async () => {
  await show(<DecisionCardsPreferenceRow workspaceId={workspaceId} canManage={false} />);
  const toggle = document.querySelector<HTMLButtonElement>('[role="switch"]');
  // Still reachable, so the reason can be read.
  expect(toggle?.getAttribute("aria-disabled")).toBe("true");
  await actRun(() => toggle?.click());
  await pass(20);
  expect(saved).toEqual([]);
});
