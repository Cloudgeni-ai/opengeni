import { afterEach, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";

import { electronStub } from "./electron-stub";

/** A banner that keeps what it said, whether it is up, and can be clicked. */
class Banner extends EventEmitter {
  static shown: Banner[] = [];
  static isSupported = () => true;
  up = false;
  constructor(readonly options: { title: string; subtitle?: string; body: string }) {
    super();
  }
  show() {
    this.up = true;
    Banner.shown.push(this);
  }
  close() {
    this.up = false;
    this.emit("close");
  }
}

mock.module("electron", () => ({ ...electronStub, Notification: Banner }));

import type { DecisionCard, ListDecisionCardsResponse, OpenGeniClient } from "@opengeni/sdk";
import { OPENGENI_WEB_PATHS } from "@opengeni/sdk/app-links";
import { cardPath, diffCards, type CardsSeen } from "../src/main/card-model";

const { InboxNotifier } = await import("../src/main/inbox-notifier");

const NOW = Date.parse("2026-03-02T10:00:00Z");
const EMPTY_INBOX = {
  items: [],
  notices: [],
  billingNotifications: [],
  needsYouCount: 0,
  unreadCount: 0,
};

const card = (id: string, over: Partial<DecisionCard> = {}): DecisionCard =>
  ({
    id,
    workspaceId: "w",
    sessionId: "s",
    sessionTitle: "Release agent",
    kind: "decision",
    title: `Card ${id}`,
    ifYouWait: "The release waits.",
    state: "waiting",
    revision: 1,
    awayUntil: null,
    ...over,
  }) as unknown as DecisionCard;

const stack = (...cards: DecisionCard[]): ListDecisionCardsResponse => ({ enabled: true, cards });

/** What each reading in turn announces and takes back. */
function readings(...lists: ListDecisionCardsResponse[]) {
  let seen: CardsSeen | null = null;
  return lists.map((list) => {
    const diff = diffCards(seen, list, NOW);
    seen = diff.seen;
    return { announce: diff.announce.map((each) => each.id), retract: diff.retract };
  });
}
const last = (...lists: ListDecisionCardsResponse[]) => readings(...lists).at(-1)!;

test("a decision is announced when it lands on top, once", () => {
  const a = card("a");
  const b = card("b");
  // What waited before the app started is not news.
  expect(readings(stack(a))[0]).toEqual({ announce: [], retract: [] });
  expect(last(stack(a), stack(b, a)).announce).toEqual(["b"]);
  expect(last(stack(a), stack(b, a), stack(b, a)).announce).toEqual([]);
  // Under the top it can wait until the person looks.
  expect(last(stack(a), stack(a, b)).announce).toEqual([]);
  // Moved above one that still waits.
  expect(last(stack(a, b), stack(b, a)).announce).toEqual(["b"]);
  // Up and down again with the same question says nothing twice.
  expect(last(stack(a), stack(b, a), stack(a, b), stack(b, a)).announce).toEqual([]);
  // Asked again with something changed.
  expect(last(stack(a, b), stack(card("a", { revision: 2 }), b)).announce).toEqual(["a"]);
});

test("nothing is announced for what the person did themselves", () => {
  const a = card("a");
  const b = card("b");
  const answered = card("a", { state: "with_agent" });
  // The card under an answered one comes up by itself.
  expect(last(stack(a, b), stack(b, answered))).toEqual({ announce: [], retract: ["a"] });
  // An answer taken back.
  expect(last(stack(b, answered), stack(a, b)).announce).toEqual([]);
  // A card brought back before its time.
  const later = card("a", { state: "away", awayUntil: "2026-03-05T08:00:00Z" });
  expect(last(stack(b, later), stack(a, b)).announce).toEqual([]);
});

test("a card put away is announced when its time comes, wherever it stands", () => {
  const a = card("a");
  const away = card("b", { state: "away", awayUntil: "2026-03-02T09:59:30Z" });
  expect(last(stack(a, away), stack(a, card("b"))).announce).toEqual(["b"]);
  expect(last(stack(a, away), stack(a, card("b")), stack(a, card("b"))).announce).toEqual([]);
});

test("something to know is never announced", () => {
  const known = card("k", { kind: "fyi", ifYouWait: null });
  expect(last(stack(), stack(known)).announce).toEqual([]);
});

test("a card's link brings it on screen in its own workspace's inbox", () => {
  expect(cardPath({ id: "c 1", workspaceId: "w" }, OPENGENI_WEB_PATHS)).toBe(
    `${OPENGENI_WEB_PATHS.inbox("w")}?card=c%201`,
  );
});

beforeEach(() => {
  Banner.shown = [];
  setSystemTime(new Date(NOW));
});
afterEach(() => {
  setSystemTime();
});

function desktop(answer: () => ListDecisionCardsResponse | Promise<ListDecisionCardsResponse>) {
  const seen = { badge: -1, reads: 0, opened: [] as string[], signedIn: true };
  const notifier = new InboxNotifier({
    accounts: () => (seen.signedIn ? [{ id: "a", label: null }] : []),
    readTimeoutMs: 20,
    client: async () =>
      ({
        listInbox: async () => EMPTY_INBOX,
        listDecisionCards: async () => {
          seen.reads += 1;
          return await answer();
        },
      }) as unknown as OpenGeniClient,
    open: () => undefined,
    openCard: (accountId, opened) => seen.opened.push(`${accountId}:${opened.id}`),
    unauthorized: () => undefined,
    setBadge: (count) => (seen.badge = count),
  });
  return { notifier, seen };
}

test("the banner says what is asked and what waiting costs, opens the card and leaves with it", async () => {
  let now = stack(card("a"), card("k", { kind: "fyi" }));
  const { notifier, seen } = desktop(() => now);
  await notifier.poll();
  // Decisions count on the Dock; things to know don't.
  expect(seen.badge).toBe(1);
  expect(Banner.shown).toEqual([]);

  now = stack(card("b"), card("a"));
  await notifier.poll();
  expect(seen.badge).toBe(2);
  const [banner] = Banner.shown;
  expect(banner?.options.title).toBe("Card b");
  expect(`${banner?.options.subtitle ?? ""}\n${banner?.options.body}`).toContain("Release agent");
  expect(banner?.options.body).toContain("If you wait: The release waits.");
  banner?.emit("click");
  expect(seen.opened).toEqual(["a:b"]);

  now = stack(card("a"), card("b", { state: "with_agent" }));
  await notifier.poll();
  expect(banner?.up).toBe(false);
  expect(Banner.shown).toHaveLength(1);
  expect(seen.badge).toBe(1);
});

test("a failed read keeps what was known; a server without cards has none", async () => {
  let fails: Error | null = null;
  const { notifier, seen } = desktop(() => {
    if (fails) throw fails;
    return stack(card("a"));
  });
  await notifier.poll();
  expect(seen.badge).toBe(1);
  fails = new Error("offline");
  await notifier.poll();
  expect(seen.badge).toBe(1);
  fails = Object.assign(new Error("not found"), { status: 404 });
  await notifier.poll();
  expect(seen.badge).toBe(0);
});

test("a read of the cards that never answers is given up, and the next one counts", async () => {
  let reads = 0;
  const { seen, notifier } = desktop(() => {
    reads += 1;
    return reads === 1 ? new Promise(() => undefined) : stack(card("a"));
  });
  await notifier.poll();
  expect(seen.badge).toBe(0);
  await notifier.poll();
  expect(seen.badge).toBe(1);
}, 2_000);

test("cards of an account signed out during the read don't come back", async () => {
  const held = Promise.withResolvers<ListDecisionCardsResponse>();
  const { seen, notifier } = desktop(() => held.promise);
  const polling = notifier.poll();
  await Bun.sleep(0);
  seen.signedIn = false;
  notifier.forget("a");
  held.resolve(stack(card("a")));
  await polling;
  expect(seen.badge).toBe(0);
});

test("where cards are off, only a change or five minutes asks again", async () => {
  const ticks: Array<() => void> = [];
  const real = globalThis.setInterval;
  globalThis.setInterval = ((run: () => void) => ticks.push(run)) as unknown as typeof setInterval;
  const settled = () => Bun.sleep(5);
  try {
    const { notifier, seen } = desktop(() => ({ enabled: false, cards: [] }));
    notifier.start();
    await settled();
    expect(seen.reads).toBe(1);
    ticks[0]?.();
    await settled();
    expect(seen.reads).toBe(1);
    await notifier.poll();
    expect(seen.reads).toBe(2);
    setSystemTime(new Date(NOW + 5 * 60_000 + 1));
    ticks[0]?.();
    await settled();
    expect(seen.reads).toBe(3);
  } finally {
    globalThis.setInterval = real;
  }
});
