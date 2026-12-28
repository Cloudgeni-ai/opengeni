import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderComponent } from "../../../packages/react/test/render-hook";

/*
 * The app-icon badge follows the shared inbox wherever the person is: a live
 * read (a note read on the web) moves it while the Inbox screen isn't open.
 */
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);

type Data = { items: Array<{ id: string }>; notices: never[] };
let data: Data | null = null;
let status = "ready";
const synced: Array<Data> = [];
const subjects: Array<string | null> = [];
let onRead: ((hinted: boolean) => void | Promise<unknown>) | undefined;
mock.module("@opengeni/react-native/timeline", () => ({
  nativeInboxAttentionCount: (inbox: Data | null) => inbox?.items.length ?? 0,
  useNativeInbox: (_client: unknown, options: { onRead?: (hinted: boolean) => void }) => {
    onRead = options.onRead;
    return { data, error: null, loading: false, refresh: async () => {} };
  },
}));
type Card = { id: string; kind: "decision" | "fyi" };
type Stack = {
  enabled: boolean;
  loaded: boolean;
  /** Without the workspaces the person doesn't look at. */
  waiting: Card[];
  everywhere: Card[];
  requestIds: Set<string>;
};
let stack: Stack | null = null;
const cardReads: string[] = [];
mock.module("@opengeni/react-native/decision-cards", () => ({
  decisionCardsNeedingYou: (read: Stack | null) =>
    read?.everywhere.filter((card) => card.kind === "decision").length ?? 0,
  entriesBesideCards: (
    items: readonly { id: string }[],
    read: Pick<Stack, "enabled" | "requestIds"> | null,
  ) => (read?.enabled ? items.filter((item) => !read.requestIds.has(item.id)) : items),
  useDecisionStack: () => stack,
  useNativeDecisionStackStore: () => cardStore,
}));
const cardStore = {
  getSnapshot: () => ({ enabled: stack?.enabled ?? null }),
  poll: async () => void cardReads.push("poll"),
  refresh: async () => void cardReads.push("refresh"),
};
const client = { listEventPage: () => undefined };
mock.module("@/account", () => ({
  useAccount: () => ({
    account: { subjectId: "user:active" },
    client,
    status,
    workspaceId: "workspace",
  }),
}));
mock.module("@/ai-consent", () => ({ useAiConsent: () => ({}) }));
type Noted = { count: number; waiting: ReadonlySet<string>; requests: ReadonlySet<string> };
const noted: Array<{ count: number; waiting: string[]; requests: string[] } | null> = [];
mock.module("@/notifications", () => ({
  noteDecisionCards: (cards: Noted | null) =>
    void noted.push(
      cards && {
        count: cards.count,
        waiting: [...cards.waiting],
        requests: [...cards.requests],
      },
    ),
  syncInboxBadge: async (inbox: Data, subjectId: string | null) => {
    synced.push(inbox);
    subjects.push(subjectId);
  },
}));
const { AppInboxProvider, useAppInbox, useInboxAttention } = await import("./inbox-store");
registerDom();

test("each inbox read moves the app-icon badge with no Inbox screen mounted", async () => {
  const { createElement } = React;
  const tree = () => createElement(AppInboxProvider, null, createElement("main"));
  const view = await renderComponent(tree());
  try {
    expect(synced).toEqual([]);
    const first: Data = { items: [{ id: "a" }, { id: "b" }], notices: [] };
    data = first;
    await view.rerender(tree());
    // A live hint's re-read after the note was read elsewhere.
    const afterRead: Data = { items: [{ id: "b" }], notices: [] };
    data = afterRead;
    await view.rerender(tree());
    await view.rerender(tree());
    expect(synced).toEqual([first, afterRead]);
    // Only the active account's notifications are cleared.
    expect(subjects).toEqual(["user:active", "user:active"]);

    // A signed-out account leaves the badge alone.
    status = "signIn";
    data = { items: [], notices: [] };
    await view.rerender(tree());
    expect(synced).toHaveLength(2);
  } finally {
    await view.unmount();
  }
});

test("the stack of cards is read with the inbox and counts in both badges", async () => {
  const { createElement } = React;
  synced.length = 0;
  noted.length = 0;
  status = "ready";
  data = { items: [{ id: "a" }], notices: [] };
  let shown = -1;
  const Badge = () => {
    shown = useInboxAttention();
    return null;
  };
  const tree = () => createElement(AppInboxProvider, null, createElement(Badge));
  const view = await renderComponent(tree());
  try {
    // Until the stack is read, no alert of a card is taken away.
    expect(noted.at(-1)).toBeNull();
    expect(shown).toBe(1);

    // A timer leaves it to the stack whether to ask; a hint always asks.
    expect(onRead?.(false)).toBeUndefined();
    expect(onRead?.(true)).toBeUndefined();
    expect(cardReads).toEqual(["poll", "refresh"]);
    stack = {
      enabled: true,
      loaded: true,
      waiting: [{ id: "card-1", kind: "decision" }],
      // A workspace that is filtered away still counts, and keeps its alerts.
      everywhere: [
        { id: "card-1", kind: "decision" },
        { id: "card-2", kind: "decision" },
        { id: "note", kind: "fyi" },
      ],
      requestIds: new Set(),
    };
    await view.rerender(tree());
    expect(noted.at(-1)).toEqual({
      count: 2,
      waiting: ["card-1", "card-2", "note"],
      requests: [],
    });
    expect(shown).toBe(3);
    // With cards on, the inbox waits for the stack that was read with it.
    expect(onRead?.(true)).toBeInstanceOf(Promise);
    // The icon follows a card that is answered while the inbox stays the same.
    expect(synced).toHaveLength(2);
  } finally {
    await view.unmount();
  }
});

test("an approval that is a card counts once, and its alert stays while it is open", async () => {
  const { createElement } = React;
  synced.length = 0;
  status = "ready";
  data = { items: [{ id: "approval" }, { id: "goal" }], notices: [] };
  stack = {
    enabled: true,
    loaded: true,
    waiting: [{ id: "approval", kind: "decision" }],
    everywhere: [{ id: "approval", kind: "decision" }],
    requestIds: new Set(["approval"]),
  };
  let shown = -1;
  let listed: string[] = [];
  const Badge = () => {
    shown = useInboxAttention();
    listed = useAppInbox().data?.items.map((item) => item.id) ?? [];
    return null;
  };
  const view = await renderComponent(createElement(AppInboxProvider, null, createElement(Badge)));
  try {
    expect(listed).toEqual(["goal"]);
    expect(shown).toBe(2);
    // The app-icon badge leaves it out itself: what is open decides which alerts stay.
    expect(synced.at(-1)?.items).toEqual([{ id: "approval" }, { id: "goal" }]);
    expect(noted.at(-1)?.requests).toEqual(["approval"]);
  } finally {
    await view.unmount();
  }
});
