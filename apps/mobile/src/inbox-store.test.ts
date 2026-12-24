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
let onRead: ((hinted: boolean) => void) | undefined;
mock.module("@opengeni/react-native/timeline", () => ({
  nativeInboxAttentionCount: (inbox: Data | null) => inbox?.items.length ?? 0,
  useNativeInbox: (_client: unknown, options: { onRead?: (hinted: boolean) => void }) => {
    onRead = options.onRead;
    return { data, error: null, loading: false, refresh: async () => {} };
  },
}));
type Stack = { loaded: boolean; waiting: Array<{ id: string; kind: "decision" | "fyi" }> };
let stack: Stack | null = null;
const cardReads: string[] = [];
mock.module("@opengeni/react-native/decision-cards", () => ({
  decisionCardsNeedingYou: (read: Stack | null) =>
    read?.waiting.filter((card) => card.kind === "decision").length ?? 0,
  useDecisionStack: () => stack,
  useNativeDecisionStackStore: () => cardStore,
}));
const cardStore = {
  poll: async () => void cardReads.push("poll"),
  refresh: async () => void cardReads.push("refresh"),
};
mock.module("@/account", () => ({
  useAccount: () => ({
    account: { subjectId: "user:active" },
    client: {},
    status,
    workspaceId: "workspace",
  }),
}));
const noted: Array<{ count: number; waiting: string[] } | null> = [];
mock.module("@/notifications", () => ({
  noteDecisionCards: (cards: { count: number; waiting: ReadonlySet<string> } | null) =>
    void noted.push(cards && { count: cards.count, waiting: [...cards.waiting] }),
  syncInboxBadge: async (inbox: Data, subjectId: string | null) => {
    synced.push(inbox);
    subjects.push(subjectId);
  },
}));
const { AppInboxProvider, useInboxAttention } = await import("./inbox-store");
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
    onRead?.(false);
    onRead?.(true);
    expect(cardReads).toEqual(["poll", "refresh"]);
    stack = {
      loaded: true,
      waiting: [
        { id: "card-1", kind: "decision" },
        { id: "card-2", kind: "decision" },
        { id: "note", kind: "fyi" },
      ],
    };
    await view.rerender(tree());
    expect(noted.at(-1)).toEqual({ count: 2, waiting: ["card-1", "card-2", "note"] });
    expect(shown).toBe(3);
    // The icon follows a card that is answered while the inbox stays the same.
    expect(synced).toHaveLength(2);
  } finally {
    await view.unmount();
  }
});
