import { expect, mock, test } from "bun:test";

import { electronStub } from "./electron-stub";

mock.module("electron", () => electronStub);

import type { ListInboxResponse, OpenGeniClient } from "@opengeni/sdk";

// After the stub: the notifier imports Electron.
const { InboxNotifier } = await import("../src/main/inbox-notifier");

const entry = (id: string, kind: string, unread: boolean, sourceKey = "k") => ({
  id,
  workspaceId: "w",
  sessionId: "s",
  sessionTitle: null,
  kind,
  sourceKey,
  title: id,
  subtitle: "",
  body: "",
  facts: [],
  link: null,
  eventSequence: null,
  choices: [],
  urgency: "normal",
  status: "open",
  unread,
  snoozedUntil: null,
  createdAt: "2026-12-08T00:00:00Z",
  updatedAt: "2026-12-08T00:00:00Z",
  resolvedAt: null,
  sessionAvailable: true,
});

test("the Dock counts what needs the person with the shared rule, connection cards included", async () => {
  const inbox = {
    items: [
      entry("q", "question", false),
      entry("card", "notification", false, "connection-card:github"),
      entry("note", "notification", true),
      entry("read-note", "notification", false),
    ],
    notices: [],
    billingNotifications: [{ read: false }, { read: true }],
    // The old chat counts, which the Dock used to show alone.
    needsYouCount: 1,
    unreadCount: 1,
  } as unknown as ListInboxResponse;
  const badges: number[] = [];
  const notifier = new InboxNotifier({
    accounts: () => [{ id: "a", label: null }],
    client: async () => ({ listInbox: async () => inbox }) as unknown as OpenGeniClient,
    open: () => undefined,
    openCard: () => undefined,
    unauthorized: () => undefined,
    setBadge: (count) => badges.push(count),
  });
  await notifier.poll();
  // Question and connection card; unread updates stay off the Dock badge.
  expect(badges.at(-1)).toBe(2);
});

test("a change during a read is read again, so the Dock never keeps the older count", async () => {
  const before = {
    items: [],
    notices: [],
    billingNotifications: [],
    needsYouCount: 0,
    unreadCount: 0,
  } as unknown as ListInboxResponse;
  const after = {
    ...before,
    items: [entry("q", "question", false)],
    needsYouCount: 1,
  } as unknown as ListInboxResponse;
  let release: () => void = () => undefined;
  const firstRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const badges: number[] = [];
  const notifier = new InboxNotifier({
    accounts: () => [{ id: "a", label: null }],
    client: async () =>
      ({
        listInbox: async () => {
          reads += 1;
          if (reads === 1) {
            // This read started before the question arrived.
            await firstRead;
            return before;
          }
          return after;
        },
      }) as unknown as OpenGeniClient,
    open: () => undefined,
    openCard: () => undefined,
    unauthorized: () => undefined,
    setBadge: (count) => badges.push(count),
  });
  const polling = notifier.poll();
  await Bun.sleep(0);
  // The inbox changed while the first read was in flight.
  const hinted = notifier.poll();
  release();
  await Promise.all([polling, hinted]);
  expect(reads).toBe(2);
  expect(badges.at(-1)).toBe(1);
});

const question = {
  items: [entry("q", "question", false)],
  notices: [],
  billingNotifications: [],
  needsYouCount: 1,
  unreadCount: 0,
} as unknown as ListInboxResponse;

test("a read that never answers is given up, so later polls read again", async () => {
  let reads = 0;
  const badges: number[] = [];
  const notifier = new InboxNotifier({
    accounts: () => [{ id: "a", label: null }],
    client: async () =>
      ({
        listInbox: () => {
          reads += 1;
          return reads === 1 ? new Promise(() => undefined) : Promise.resolve(question);
        },
      }) as unknown as OpenGeniClient,
    open: () => undefined,
    openCard: () => undefined,
    unauthorized: () => undefined,
    setBadge: (count) => badges.push(count),
    readTimeoutMs: 20,
  });
  await notifier.poll();
  await notifier.poll();
  expect(badges.at(-1)).toBe(1);
}, 2_000);

test("an account whose client can't be made doesn't stop the others", async () => {
  const badges: number[] = [];
  const notifier = new InboxNotifier({
    accounts: () => [
      { id: "broken", label: null },
      { id: "a", label: null },
    ],
    client: async (id) => {
      if (id === "broken") throw new Error("no client");
      return { listInbox: async () => question } as unknown as OpenGeniClient;
    },
    open: () => undefined,
    openCard: () => undefined,
    unauthorized: () => undefined,
    setBadge: (count) => badges.push(count),
  });
  await notifier.poll();
  expect(badges.at(-1)).toBe(1);
});

/** One account whose read answers only when the test says so. */
function slowAccount(answer: () => ListInboxResponse) {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const client = () =>
    ({
      listInbox: async () => {
        await held;
        return answer();
      },
    }) as unknown as OpenGeniClient;
  const state = { signedIn: true, client: client(), badges: [] as number[], signedOut: 0 };
  const notifier = new InboxNotifier({
    accounts: () => (state.signedIn ? [{ id: "a", label: null }] : []),
    client: async () => (state.signedIn ? state.client : null),
    open: () => undefined,
    openCard: () => undefined,
    unauthorized: () => (state.signedOut += 1),
    setBadge: (count) => state.badges.push(count),
  });
  return { state, notifier, release: () => release(), client };
}
const refused = () => {
  throw Object.assign(new Error("unauthorized"), { status: 401 });
};

test("an account signed out during a read doesn't come back to the badge", async () => {
  const { state, notifier, release } = slowAccount(() => question);
  const polling = notifier.poll();
  await Bun.sleep(0);
  state.signedIn = false;
  notifier.forget("a");
  release();
  await polling;
  expect(state.badges.at(-1)).toBe(0);
});

test("a refused credential signs out only the sign-in it belonged to", async () => {
  const current = slowAccount(refused);
  current.release();
  await current.notifier.poll();
  expect(current.state.signedOut).toBe(1);

  const replaced = slowAccount(refused);
  const polling = replaced.notifier.poll();
  await Bun.sleep(0);
  // Signed in again meanwhile: a new credential, so a new client.
  replaced.state.client = replaced.client();
  replaced.release();
  await polling;
  expect(replaced.state.signedOut).toBe(0);
});
