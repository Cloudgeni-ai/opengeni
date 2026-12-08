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

test("the Dock counts what the web rail counts: what needs the person plus unread updates", async () => {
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
    unauthorized: () => undefined,
    setBadge: (count) => badges.push(count),
  });
  await notifier.poll();
  // Question, connection card, unread note, unread billing notice.
  expect(badges.at(-1)).toBe(4);
});
