import { afterEach, beforeEach, expect, test } from "bun:test";
import type { DecisionCard } from "@opengeni/sdk";
import type { AppContextValue } from "@opengeni/react/app/app-context";
import { useState } from "react";
import { pressCardsAtOnce } from "../../../../packages/react/test/decision-cards-in-place";
import { actRun, registerDom, renderComponent } from "../../../../packages/react/test/render-hook";

/*
 * The Inbox opens on the workspace the person is in, says what waits in the
 * others, and the sidebar counts the same cards.
 */
registerDom();
pressCardsAtOnce();
const { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { AppContext } = await import("@opengeni/react/app/app-context");
const { inboxRailBadge, inboxStoreFor, useInboxOfWorkspace } =
  await import("@opengeni/react/app/lib/inbox");
await import("../navigation-host");
const { InboxRoute } = await import("./inbox");

const accountId = "account";
const subjectId = "user:owner";
const ALL = `opengeni:decision-cards:all-workspaces:${subjectId}`;

const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
let pageWidth = 1200;
beforeEach(() => {
  pageWidth = 1200;
  localStorage.clear();
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => pageWidth,
  });
});
afterEach(async () => {
  await leave();
  if (width) Object.defineProperty(HTMLElement.prototype, "clientWidth", width);
  else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
});

/** Beside the page on a narrow screen: its Inbox entry is only there while the menu is open. */
let openMenu = (_open: boolean) => {};
function Menu() {
  const [shown, setShown] = useState(false);
  openMenu = setShown;
  return shown ? <MenuInbox /> : null;
}
function MenuInbox() {
  const { open: press } = useInboxOfWorkspace("harbor");
  return (
    <button type="button" onClick={press}>
      Inbox in the menu
    </button>
  );
}

let view: Awaited<ReturnType<typeof renderComponent>> | null = null;
/** Closes the app. */
const leave = async () => {
  await view?.unmount();
  view = null;
};

const at = "2026-12-20T08:00:00.000Z";
const card = (id: string, workspaceId: string, over: Partial<DecisionCard> = {}): DecisionCard => ({
  id,
  workspaceId,
  sessionId: `chat-${id}`,
  sessionTitle: `Chat ${id}`,
  sessionAvatar: null,
  agentId: null,
  kind: "decision",
  title: `Question ${id}`,
  body: "",
  ifYouWait: "Nothing happens.",
  suggestion: null,
  facts: [],
  draft: null,
  pictures: [],
  choices: [],
  suggestedChoiceId: null,
  link: null,
  yesLabel: "Yes",
  noLabel: "No",
  changed: null,
  decideBy: null,
  state: "waiting",
  revision: 1,
  awayUntil: null,
  failed: false,
  answers: [],
  eventSequence: 1,
  createdAt: at,
  updatedAt: at,
  ...over,
});
const note = (id: string, workspaceId: string, over: object = {}) => ({
  id,
  workspaceId,
  sessionId: `chat-${id}`,
  sessionTitle: `Chat ${id}`,
  kind: "notification",
  sourceKey: id,
  title: `Note ${id}`,
  subtitle: "",
  body: "",
  facts: [],
  link: null,
  eventSequence: null,
  choices: [],
  urgency: "normal",
  status: "open",
  unread: true,
  snoozedUntil: null,
  createdAt: at,
  updatedAt: at,
  resolvedAt: null,
  ...over,
});

const CARDS = [
  card("n1", "north", { priority: 5 }),
  card("h1", "harbor"),
  card("h2", "harbor"),
  card("n2", "north"),
  card("n3", "north", { kind: "fyi" }),
];

async function open(
  options: { cards?: DecisionCard[]; items?: object[]; path?: string; on?: string[] } = {},
) {
  const seen: string[] = [];
  const context = {
    client: {
      listDecisionCards: async () => ({ enabled: true, cards: options.cards ?? CARDS }),
      listInbox: async () => ({ items: options.items ?? [], unreadCount: 0, needsYouCount: 0 }),
      updateInboxItem: async (id: string) => void seen.push(id),
    },
    accessKeyVersion: 0,
    authSession: null,
    clientConfig: { voiceInput: { available: false }, mcpServers: [] },
    accessContext: {
      mode: "managed",
      subjectId,
      defaultAccountId: accountId,
      defaultWorkspaceId: "harbor",
      workspaceGrants: [],
      accountGrants: [],
    },
    workspaces: ["harbor", "north", "empty"].map((id) => ({
      id,
      accountId,
      name: { harbor: "Harbor", north: "North", empty: "Empty" }[id],
      settings: { decisionCardsEnabled: (options.on ?? ["harbor", "north", "empty"]).includes(id) },
    })),
  } as unknown as AppContextValue;
  const root = createRootRoute();
  const inbox = createRoute({
    getParentRoute: () => root,
    path: "/workspaces/$workspaceId/inbox",
    validateSearch: (search: { card?: string; view?: "more" }) => search,
    component: () => <InboxRoute {...inbox.useSearch()} {...inbox.useParams()} />,
  });
  const router = createRouter({
    routeTree: root.addChildren([inbox]),
    history: createMemoryHistory({
      initialEntries: [options.path ?? "/workspaces/harbor/inbox"],
    }),
  });
  view = await renderComponent(
    // oxlint-disable-next-line react/jsx-no-constructed-context-values -- one stable fixture created outside React rendering
    <AppContext.Provider value={context}>
      <Menu />
      <RouterProvider router={router} />
    </AppContext.Provider>,
  );
  const store = inboxStoreFor(context);
  await until(() => store.cards?.getSnapshot()?.loaded === true && store.snapshot.data !== null);
  await pass();
  return {
    seen,
    go: (href: string) => actRun(() => router.navigate({ href })),
    stack: () => store.cards!.getSnapshot()!,
    badge: () => inboxRailBadge(store.snapshot.data, undefined, store.cards!.getSnapshot()),
  };
}

const pass = (ms = 0) => actRun(() => new Promise((resolve) => setTimeout(resolve, ms)));
async function until(what: () => boolean) {
  for (let tries = 0; tries < 100 && !what(); tries += 1) await pass(20);
  expect(what()).toBe(true);
}
const current = () =>
  document.querySelector('[data-decision-card][data-mode="current"] h2')?.textContent ?? null;
/** A number is kept with its word by a space that doesn't break. */
const words = (raw: string | null) => (raw ?? "").replace(/\s/g, " ");
const text = () => words(document.body.textContent);
const button = (starts: string) =>
  [...document.querySelectorAll<HTMLElement>("button, a")].find((each) =>
    words(each.getAttribute("aria-label") ?? each.textContent).startsWith(starts),
  );
const press = async (starts: string) => {
  const found = button(starts);
  expect(found, starts).toBeDefined();
  await actRun(() => found!.click());
};
/** Picks from the page's menu, which says how much waits in each. */
const choices = async () => {
  await actRun(() => {
    button("Workspace:")!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
};
const pick = async (name: string) => {
  const item = (await choices()).find((each) => each.textContent?.startsWith(name))!;
  await actRun(() => item.click());
};

test("the Inbox opens on the workspace the person is in, and the sidebar counts the same", async () => {
  const page = await open();
  expect(current()).toBe("Question h1");
  expect(button("Workspace: Harbor")).toBeDefined();
  expect(page.badge()).toEqual({ count: 2, updates: 1 });
  expect(button("3 waiting in North")).toBeDefined();
  // What can't wait there says what it is, and where.
  expect(button("Now · NorthQuestion n1")).toBeDefined();
  expect((await choices()).map((each) => each.textContent)).toEqual([
    "All workspaces5",
    "Harbor2",
    "North3",
    "Empty0",
  ]);
});

test("it follows to the next workspace; all of them, once chosen, stays", async () => {
  const page = await open();
  await page.go("/workspaces/north/inbox");
  expect(current()).toBe("Question n1");
  expect(page.stack().only).toBe("north");
  // For now, and no longer than the page.
  await pick("Harbor");
  expect(current()).toBe("Question h1");
  await page.go("/workspaces/harbor/inbox");
  await page.go("/workspaces/north/inbox");
  expect(page.stack().only).toBe("north");

  await pick("All workspaces");
  expect(localStorage.getItem(ALL)).toBe("1");
  expect(page.badge().count).toBe(4);
  await page.go("/workspaces/harbor/inbox");
  expect(page.stack().only).toBeNull();
  await leave();

  const later = await open();
  expect(later.stack().only).toBeNull();
  await pick("Harbor");
  expect(localStorage.getItem(ALL)).toBeNull();
  expect(later.stack().only).toBe("harbor");
});

test("an empty workspace says so, and what waits elsewhere", async () => {
  const page = await open({ path: "/workspaces/empty/inbox" });
  expect(current()).toBeNull();
  expect(text()).toContain("Nothing is waiting in Empty");
  expect(text()).toContain("5 waiting in your other workspaces.");
  // Nothing to answer here, but something elsewhere can't wait.
  expect(page.badge()).toEqual({ count: 0, updates: 1 });
  await press("Show them");
  expect(page.stack().only).toBeNull();
  // Only for now: nobody chose it.
  expect(localStorage.getItem(ALL)).toBeNull();
});

test("a card from another workspace shows by its address, and nothing the person chose changes", async () => {
  const page = await open({ path: "/workspaces/harbor/inbox?card=n2" });
  await until(() => current() === "Question n2");
  expect(page.stack().only).toBe("harbor");
  expect(localStorage.getItem(ALL)).toBeNull();
  // It says where it is from.
  expect(button("Open chat, Chat n2, North")).toBeDefined();
  await press("Now · North");
  expect(current()).toBe("Question n1");
  expect(page.stack().only).toBe("harbor");
});

test("opening the menu changes nothing on the page; its Inbox entry goes back", async () => {
  const page = await open({ path: "/workspaces/harbor/inbox?card=n2" });
  await until(() => current() === "Question n2");
  await actRun(() => openMenu(true));
  expect(current()).toBe("Question n2");
  await actRun(() => openMenu(false));
  await pick("North");
  await actRun(() => openMenu(true));
  expect(page.stack().only).toBe("north");
  await press("Inbox in the menu");
  expect(page.stack().only).toBe("harbor");
});

test("a narrow page tells the one that can't wait, or how many wait", async () => {
  pageWidth = 390;
  await open();
  expect(button("Now · North")).toBeDefined();
  expect(button("3 waiting in North")).toBeUndefined();
  await leave();
  const quiet = await open({ cards: CARDS.slice(1) });
  await press("2 waiting in North");
  expect(quiet.stack().only).toBe("north");
});

test("with cards in one workspace there is nothing to choose, and no more is said", async () => {
  await open({ cards: [CARDS[1]!], on: ["harbor"] });
  expect(button("Workspace:")).toBeUndefined();
  expect(text()).not.toContain("waiting in");
});

test("what isn't a card follows the same choice, and stays unread where it isn't shown", async () => {
  const items = [note("a", "harbor"), note("b", "north")];
  const page = await open({ items, path: "/workspaces/harbor/inbox?view=more" });
  await until(() => text().includes("Note a"));
  expect(text()).not.toContain("Note b");
  await pass(1600);
  expect(page.seen).toEqual(["a"]);
  await press("More in your other workspaces");
  await until(() => text().includes("Note b"));
  expect(localStorage.getItem(ALL)).toBeNull();
});

test("an urgent note from another workspace says where it is from, and opens there", async () => {
  const items = [note("b", "north", { urgency: "time_sensitive" })];
  const page = await open({ items });
  await press("NorthNote b");
  await until(() => text().includes("Also in your inbox"));
  expect(page.stack().here.workspaceId).toBe("north");
  expect(text()).toContain("Note b");
});

test("something that isn't a card and needs the person elsewhere is counted there", async () => {
  const items = [note("p", "north", { kind: "goal_paused" })];
  const page = await open({ items, cards: [CARDS[1]!] });
  expect(page.badge().count).toBe(1);
  await press("1 waiting in your other workspaces");
  expect(text()).toContain("1 more thing needs you");
});
