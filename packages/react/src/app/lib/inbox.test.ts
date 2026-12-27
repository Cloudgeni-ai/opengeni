import { describe, expect, test } from "bun:test";
import type { ListInboxResponse } from "@opengeni/sdk";
import type { DecisionStackSnapshot } from "../../decision-cards-model";

import type { DecisionCardsGate } from "./decision-cards-gate";
import {
  hasInbox,
  inboxBesideCards,
  inboxNeedsYouAnywhere,
  inboxRailBadge,
  inboxWorkspaces,
  inboxItemSessionId,
  inboxLinkAppPath,
  inboxView,
  InboxStore,
} from "./inbox";

describe("hasInbox", () => {
  test("only a signed-in person without a key credential has an inbox", () => {
    expect(hasInbox({ subjectId: "user:123" })).toBe(true);
    expect(hasInbox({ subjectId: "user:123", credential: { kind: "api_key" } })).toBe(false);
    expect(hasInbox({ subjectId: "configured:host-user" })).toBe(false);
    expect(hasInbox({ subjectId: "dev" })).toBe(false);
    expect(hasInbox(null)).toBe(false);
  });

  test("a local install's built-in human has an inbox; keys, agents and other modes do not", () => {
    const human = { principalKind: "human_session" };
    expect(hasInbox({ mode: "local", subjectId: "dev", workspaceGrants: [human] })).toBe(true);
    expect(hasInbox({ mode: "local", subjectId: "dev", workspaceGrants: [] })).toBe(false);
    expect(hasInbox({ mode: "configured", subjectId: "dev", workspaceGrants: [human] })).toBe(
      false,
    );
    expect(
      hasInbox({
        mode: "local",
        subjectId: "dev",
        workspaceGrants: [human],
        credential: { kind: "workspace_api_key" },
      }),
    ).toBe(false);
    expect(
      hasInbox({ mode: "local", subjectId: "dev", workspaceGrants: [{ principalKind: "agent" }] }),
    ).toBe(false);
    expect(
      hasInbox({
        mode: "local",
        subjectId: "dev",
        workspaceGrants: [{ ...human, metadata: { delegated: true } }],
      }),
    ).toBe(false);
    expect(
      hasInbox({ mode: "local", subjectId: "configured:host-user", workspaceGrants: [human] }),
    ).toBe(false);
  });
});

describe("InboxStore", () => {
  test("treats a 200 without an item list as a failed load and keeps the last good list", async () => {
    const good: ListInboxResponse = { items: [], needsYouCount: 0, unreadCount: 0 };
    let next: unknown = good;
    const store = new InboxStore({ listInbox: async () => next as ListInboxResponse });
    await store.refresh();
    expect(store.snapshot).toEqual({ data: good, error: null, loading: false });

    next = {};
    await store.refresh();
    expect(store.snapshot.data).toBe(good);
    expect(store.snapshot.error).toBeInstanceOf(Error);
  });

  test("a live hint re-reads once per change, and a change during a read reads again after it", async () => {
    let reads = 0;
    let release!: () => void;
    let gate: Promise<void> | null = null;
    const store = new InboxStore({
      listInbox: async () => {
        reads += 1;
        if (gate) await gate;
        return { items: [], needsYouCount: 0, unreadCount: 0 } as ListInboxResponse;
      },
    });
    await store.refresh();
    expect(reads).toBe(1);
    // The revision a reader mounts with is not a change; each new one is, once.
    expect(store.takeHint(0)).toBe(false);
    expect(store.takeHint(1)).toBe(true);
    expect(store.takeHint(1)).toBe(false);
    store.invalidate();
    await Bun.sleep(0);
    expect(reads).toBe(2);
    // A change hinted while a read is in flight may predate it: one more read follows.
    gate = new Promise((resolve) => (release = resolve));
    void store.refresh();
    await Bun.sleep(0);
    expect(reads).toBe(3);
    store.invalidate();
    store.invalidate();
    gate = null;
    release();
    await Bun.sleep(25);
    expect(reads).toBe(4);
  });

  test("the rail's number is what waits on the person; unread updates and billing are its dot", async () => {
    const response = {
      items: [
        { kind: "question", sourceKey: "q", unread: false, snoozedUntil: null },
        { kind: "notification", sourceKey: "daily", unread: true, snoozedUntil: null },
        { kind: "notification", sourceKey: "connection-card:x", unread: false, snoozedUntil: null },
      ],
      billingNotifications: [{ read: false }],
      needsYouCount: 1,
      unreadCount: 1,
    } as unknown as ListInboxResponse;
    // The question and the connection card wait (read or not); the unread note
    // and the unread, non-blocking billing notice are updates.
    expect(inboxRailBadge(response)).toEqual({ count: 2, updates: 2 });
    // A blocking billing notice the person can act on joins the number.
    expect(inboxRailBadge(response, () => true)).toEqual({ count: 3, updates: 1 });
  });

  test("a question that is a card in the stack counts once", () => {
    const response = {
      items: [
        { id: "ask", workspaceId: "w", kind: "question", unread: true, snoozedUntil: null },
        { id: "paused", workspaceId: "w", kind: "goal_paused", unread: true, snoozedUntil: null },
      ],
      needsYouCount: 2,
      unreadCount: 2,
    } as unknown as ListInboxResponse;
    const stack = {
      enabled: true,
      needsYou: 1,
      here: { workspaceId: null, needsYou: 1, pressing: [] },
      requestIds: new Set(["ask"]),
    } as unknown as DecisionStackSnapshot;
    expect(inboxRailBadge(response, undefined, stack).count).toBe(2);
    expect(inboxBesideCards(response, stack).items.map((item) => item.id)).toEqual(["paused"]);
    // With cards off, the list is as it always was.
    expect(inboxBesideCards(response, { ...stack, enabled: false })).toBe(response);
  });

  test("the count is of the workspace the Inbox shows; what can't wait elsewhere is a dot", () => {
    const item = (id: string, workspaceId: string, over: object) => ({
      id,
      workspaceId,
      sourceKey: id,
      unread: true,
      snoozedUntil: null,
      createdAt: "2026-12-09T08:00:00Z",
      ...over,
    });
    const paused = item("paused", "v", { kind: "goal_paused" });
    const note = item("note", "v", { kind: "notification" });
    const response = { items: [paused, note] } as unknown as ListInboxResponse;
    const here = { workspaceId: "w" as string | null, needsYou: 1, pressing: [] as unknown[] };
    const stack = (over: object = {}) =>
      ({
        enabled: true,
        needsYou: 5,
        here: { ...here, ...over },
        requestIds: new Set(),
      }) as unknown as DecisionStackSnapshot;
    const badge = (over?: object, inbox: ListInboxResponse | null = response) =>
      inboxRailBadge(inbox, undefined, stack(over));

    expect(badge()).toEqual({ count: 1, updates: 0 });
    expect(badge({ workspaceId: null, needsYou: 5 })).toEqual({ count: 6, updates: 1 });
    expect(badge({ needsYou: 0, pressing: [{}] })).toEqual({ count: 0, updates: 1 });
    expect(badge({ needsYou: 0, pressing: [{}] }, null)).toEqual({ count: 0, updates: 1 });
    const urgent = { ...note, urgency: "time_sensitive" };
    expect(badge({ needsYou: 0 }, { ...response, items: [urgent] } as never)).toEqual({
      count: 0,
      updates: 1,
    });
    // Someone who hid the Inbox still finds the way to it.
    expect(inboxNeedsYouAnywhere(response, stack({ needsYou: 0 }))).toBe(true);
    expect(inboxNeedsYouAnywhere(response, null)).toBe(true);
    expect(inboxNeedsYouAnywhere(null, null)).toBe(false);
    // With cards off, everything counts as it always did.
    expect(inboxRailBadge(response, undefined, { ...stack(), enabled: false })).toEqual({
      count: 1,
      updates: 1,
    });
  });

  test("the workspaces to choose between: with cards on, or with something in the inbox", () => {
    const workspaces = [
      { id: "cards", settings: { decisionCardsEnabled: true } },
      { id: "nothing", settings: {} },
      { id: "here", settings: {} },
      { id: "note", settings: {} },
    ] as never;
    expect(inboxWorkspaces("here", workspaces, [{ workspaceId: "note" }])).toEqual([
      "here",
      "cards",
      "note",
    ]);
  });

  test("a new question shows as a card first: the inbox waits for the stack read with it", async () => {
    let release!: () => void;
    let reads = 0;
    const cards = {
      enabled: true,
      read: () =>
        reads++ ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve(),
    } as unknown as DecisionCardsGate;
    const response = { items: [], needsYouCount: 0, unreadCount: 0 } as ListInboxResponse;
    const store = new InboxStore({ listInbox: async () => ({ ...response }) }, cards);
    await store.refresh();
    const before = store.snapshot.data;
    expect(before).not.toBeNull();
    store.invalidate();
    await Bun.sleep(25);
    expect(store.snapshot.data).toBe(before);
    release();
    await Bun.sleep(25);
    expect(store.snapshot.data).not.toBe(before);
  });

  test("an item marked read here stays read when a read lands before the server has it", async () => {
    const item = {
      id: "note",
      workspaceId: "w",
      sessionId: "s",
      sessionTitle: null,
      kind: "notification",
      sourceKey: "daily",
      title: "Daily",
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
      createdAt: "2026-12-08T00:00:00Z",
      updatedAt: "2026-12-08T00:00:00Z",
      resolvedAt: null,
    };
    let listed = [item];
    const store = new InboxStore({
      listInbox: async () =>
        ({
          items: listed,
          needsYouCount: 0,
          unreadCount: listed.filter((entry) => entry.unread).length,
          attention: { needsYou: 0, updates: listed.filter((entry) => entry.unread).length },
        }) as unknown as ListInboxResponse,
    });
    await store.refresh();
    store.patchItems((items) => items.map((entry) => ({ ...entry, unread: false })));
    expect(inboxRailBadge(store.snapshot.data)).toEqual({ count: 0, updates: 0 });
    // The server has not recorded the read yet: still read here, counts included.
    await store.refresh();
    expect(store.snapshot.data!.items[0]!.unread).toBe(false);
    expect(store.snapshot.data!.unreadCount).toBe(0);
    expect(inboxRailBadge(store.snapshot.data)).toEqual({ count: 0, updates: 0 });
    // The note changed since it was read: unread again.
    listed = [{ ...item, updatedAt: "2026-12-08T01:00:00Z" }];
    await store.refresh();
    expect(store.snapshot.data!.items[0]!.unread).toBe(true);
    expect(inboxRailBadge(store.snapshot.data)).toEqual({ count: 0, updates: 1 });
  });
});

describe("notices about something other than a chat", () => {
  test("their link opens in this app when it points here", () => {
    const origin = "https://console.example.test";
    const path = "/workspaces/w/organization?section=models&account=org:claude:c";
    expect(inboxLinkAppPath(path, origin)).toBe(path);
    expect(inboxLinkAppPath(`${origin}${path}#top`, origin)).toBe(`${path}#top`);
    expect(inboxLinkAppPath("https://elsewhere.example.test/x", origin)).toBeNull();
    expect(inboxLinkAppPath("//elsewhere.example.test/x", origin)).toBeNull();
    expect(inboxLinkAppPath("not a url", origin)).toBeNull();
  });

  test("only an item from a chat names its session", () => {
    expect(inboxItemSessionId({ sessionId: "s", kind: "question" })).toBe("s");
    expect(() => inboxItemSessionId({ sessionId: null, kind: "notification" })).toThrow();
  });

  test("show in one list with the chat items, newest first, and count toward the dot", () => {
    const base = {
      workspaceId: "w",
      sessionTitle: null,
      sourceKey: "k",
      title: "t",
      subtitle: "",
      body: "",
      facts: [],
      eventSequence: null,
      choices: [],
      urgency: "normal" as const,
      status: "open" as const,
      snoozedUntil: null,
      createdAt: "2026-11-01T00:00:00Z",
      resolvedAt: null,
    };
    const view = inboxView({
      items: [
        {
          ...base,
          id: "item",
          sessionId: "s",
          kind: "reply",
          link: null,
          unread: false,
          updatedAt: "2026-11-01T00:00:00Z",
        },
      ],
      notices: [
        {
          ...base,
          id: "notice",
          sessionId: null,
          kind: "notification",
          link: { url: "/workspaces/w/organization?section=models", label: "Sign in again" },
          unread: true,
          updatedAt: "2026-11-02T00:00:00Z",
          sessionAvailable: false,
        },
      ],
      needsYouCount: 0,
      unreadCount: 0,
    });
    expect(view.items.map((entry) => entry.id)).toEqual(["notice", "item"]);
    expect("notices" in view).toBe(false);
    expect(inboxRailBadge(view)).toEqual({ count: 0, updates: 1 });
  });
});
