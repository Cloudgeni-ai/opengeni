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
