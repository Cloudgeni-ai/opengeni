import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { DecisionCard } from "@opengeni/sdk";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import {
  decisionCardsInChatDone,
  DecisionStackStore,
  type DecisionStackSnapshot,
} from "../../../packages/react/src/decision-cards-model";
import { actRun, registerDom, renderComponent } from "../../../packages/react/test/render-hook";

/*
 * One chat's cards as a sheet over that chat, among the app's other screens. The
 * real screens and the real store, with the router's stack of screens and the
 * deck's rule for when it closes in place of the native ones.
 */
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
const { createContext, createElement, useContext, useEffect, useRef, useSyncExternalStore } = React;

type Route = { key: string; name: string; params: Record<string, string | undefined> };
let routes: Route[] = [];
let keys = 0;
let rerender: () => void = () => undefined;
const set = (next: Route[]) => {
  routes = next;
  rerender();
};
const push = (path: string) => {
  const [name = "", id] = path.replace(/^\//u, "").split("/");
  keys += 1;
  set([...routes, { key: `${name}-${keys}`, name, params: id ? { id } : {} }]);
};
const RouteContext = createContext<Route>(null as never);
const STACK = "the-stack";
/** What the router's own stack does with GO_BACK. */
const goBack = (source: string, target?: string) => {
  const at = target === STACK ? routes.findIndex((each) => each.key === source) : routes.length - 1;
  if (at > 0) set(routes.filter((_, index) => index !== at));
};
mock.module("expo-router", () => ({
  router: {
    push,
    replace: (path: string) => {
      routes = routes.slice(0, -1);
      push(path);
    },
    setParams: (next: Route["params"]) => {
      const top = routes.at(-1)!;
      set([...routes.slice(0, -1), { ...top, params: { ...top.params, ...next } }]);
    },
  },
  useIsFocused: () => useContext(RouteContext).key === routes.at(-1)?.key,
  useLocalSearchParams: () => useContext(RouteContext).params,
  useNavigation: () => {
    const { key } = useContext(RouteContext);
    return React.useMemo(
      () => ({
        canGoBack: () => routes.length > 1,
        dispatch: (action: (state: { key: string }) => { type: string; target?: string }) => {
          const { target, type } = action({ key: STACK });
          if (type === "GO_BACK") goBack(key, target);
        },
      }),
      [key],
    );
  },
}));
mock.module("react-native", () => ({
  Pressable: () => null,
  Text: () => null,
  View: ({ children }: { children?: React.ReactNode }) => createElement("div", null, children),
}));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
mock.module("@opengeni/react-native/timeline", () => ({
  fontStyle: () => ({}),
  Icon: () => null,
  nativeInboxAttentionCount: () => 0,
  nativeInboxHasUpdates: () => false,
  nativeInboxUrgentTitle: () => null,
  useNativeTimelineTheme: () => ({ colors: {} }),
}));
mock.module("@opengeni/react-native/decision-cards", () => ({ DecisionStackStore }));
mock.module("@/theme", () => ({
  AppThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));
mock.module("@/app-links", () => ({ appSessionPath: (id: string) => `/session/${id}` }));
mock.module("@/app-tab-bar", () => ({ ChatsMenuButton: () => null }));
mock.module("@/app-tabs", () => ({ tabBarHeight: () => 0 }));
mock.module("@/over-sheet", () => ({ useOverSheet: () => false }));
let store: DecisionStackStore;
const useStack = () => useSyncExternalStore(store.subscribe, store.getSnapshot);
mock.module("@/inbox-store", () => ({
  useAppDecisionCards: () => ({ store, stack: useStack() }),
  useAppInbox: () => ({ data: null }),
}));
type Deck = {
  chat?: { onClose: () => void };
  onOpenChat: (card: DecisionCard) => void;
  stack: DecisionStackSnapshot;
};
/** The decks on screen, by the screen they stand in. */
const decks = new Map<string, Deck>();
mock.module("@/decision-deck", () => ({
  AppDecisionDeck: ({ chat, onOpenChat }: Omit<Deck, "stack">) => {
    const stack = useStack();
    const { key } = useContext(RouteContext);
    decks.set(key, { ...(chat ? { chat } : {}), onOpenChat, stack });
    useEffect(() => () => void decks.delete(key), [key]);
    const front = key === routes.at(-1)?.key;
    const over = chat !== undefined && front && decisionCardsInChatDone(stack);
    const close = useRef(chat?.onClose);
    close.current = chat?.onClose;
    useEffect(() => {
      if (over) close.current?.();
    }, [over]);
    return null;
  },
}));

const { default: SessionCardsScreen } = await import("../app/session-cards/[id]");
const { InboxCards } = await import("./inbox-cards");
registerDom();

const card = (id: string, sessionId: string) =>
  ({
    id,
    workspaceId: "w",
    sessionId,
    kind: "decision",
    title: id,
    choices: [],
    state: "waiting",
    revision: 1,
    answers: [],
    priority: 3,
    awayUntil: null,
    createdAt: "2026-01-05T08:00:00.000Z",
    updatedAt: "2026-01-05T08:00:00.000Z",
  }) as unknown as DecisionCard;

let cards: DecisionCard[] = [];
const settle = (id: string) => {
  cards = cards.map((each) =>
    each.id === id ? ({ ...each, state: "withdrawn" } as DecisionCard) : each,
  );
};
/** A card is taken back by its agent, and the person has read that it was. */
const gone = async (id: string) => {
  settle(id);
  await actRun(async () => {
    await store.refresh();
    store.dismissNotice();
  });
};

function App() {
  const [, again] = React.useReducer((count: number) => count + 1, 0);
  rerender = again;
  return routes.map((route) =>
    createElement(
      RouteContext.Provider,
      { key: route.key, value: route },
      route.name === "session-cards"
        ? createElement(SessionCardsScreen)
        : route.name === "inbox"
          ? createElement(InboxCards, { store })
          : null,
    ),
  );
}

let view: Awaited<ReturnType<typeof renderComponent>>;
/** The chip in chat "a" was pressed. */
beforeEach(async () => {
  cards = [card("one", "a"), card("two", "b"), card("three", "c")];
  store = new DecisionStackStore({
    client: { listDecisionCards: async () => ({ enabled: true, cards }) } as never,
    subjectId: "me",
  });
  await store.refresh();
  routes = [];
  decks.clear();
  push("/inbox");
  push("/session/a");
  view = await renderComponent(createElement(App));
  await go("/session-cards/a");
});
afterEach(async () => {
  await view.unmount();
  store.stop();
});

const go = (path: string) => actRun(() => push(path));
const back = () => actRun(() => goBack(routes.at(-1)!.key));
const screens = () => routes.map(({ name, params }) => [name, params.id].filter(Boolean).join("/"));
const front = () => decks.get(routes.at(-1)!.key);
const waiting = () => front()?.stack.waiting.map((each) => each.id);
const press = () => actRun(() => front()!.chat!.onClose());
const under = ["inbox", "session/a"];

test("it closes itself after the last answer, once", async () => {
  expect(waiting()).toEqual(["one"]);
  const { chat } = front()!;
  await gone("one");
  expect(screens()).toEqual(under);
  // A press on Close that came at the same time leaves the chat where it is.
  await actRun(() => chat!.onClose());
  expect(screens()).toEqual(under);
  expect(store.getSnapshot().chat).toBeNull();
});

for (const page of ["/viewer/report", "/session/b"]) {
  test(`${page} on top of it stays when the last card is settled`, async () => {
    await go(page);
    await gone("one");
    expect(screens()).toEqual([...under, "session-cards/a", page.slice(1)]);
    // There is nothing left to come back to.
    await back();
    expect(screens()).toEqual(under);
  });

  test(`Close works after coming back from ${page}`, async () => {
    await go(page);
    await back();
    expect(waiting()).toEqual(["one"]);
    await press();
    expect(screens()).toEqual(under);
  });
}

test("another chat, opened from a card, has its own", async () => {
  await go("/session/b");
  await go("/session-cards/b");
  expect(screens()).toEqual([...under, "session-cards/a", "session/b", "session-cards/b"]);
  expect(waiting()).toEqual(["two"]);
  await press();
  expect(screens()).toEqual([...under, "session-cards/a", "session/b"]);
  // And the first has its own again.
  await back();
  expect(screens()).toEqual([...under, "session-cards/a"]);
  expect(waiting()).toEqual(["one"]);
  await press();
  expect(screens()).toEqual(under);
});

test("the Inbox over it has the whole stack, and the card that was asked for", async () => {
  await go("/inbox");
  expect(waiting()).toEqual(["one", "two", "three"]);
  await actRun(() => set([...routes.slice(0, -1), { ...routes.at(-1)!, params: { card: "one" } }]));
  expect(front()!.stack).toMatchObject({ chat: null, current: { id: "one" } });
  expect(screens()).toEqual([...under, "session-cards/a", "inbox"]);
  await back();
  expect(waiting()).toEqual(["one"]);
  expect(screens()).toEqual([...under, "session-cards/a"]);
});

test("a card's chat opens: this one by closing, another in its place", async () => {
  await actRun(() => front()!.onOpenChat(card("one", "a")));
  expect(screens()).toEqual(under);
  await go("/session-cards/a");
  await actRun(() => front()!.onOpenChat(card("two", "b")));
  expect(screens()).toEqual([...under, "session/b"]);
});

test("a card from another chat that is asked for closes it", async () => {
  await actRun(() => store.open("two"));
  expect(screens()).toEqual(under);
  expect(store.getSnapshot()).toMatchObject({ chat: null, current: { id: "two" } });
});
