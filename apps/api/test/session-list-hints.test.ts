import { expect, spyOn, test } from "bun:test";
import { waitFor } from "@opengeni/testing/process";
import type { SessionListChangeSource, SessionListNotification } from "@opengeni/db";
import {
  subscribeSessionListHints,
  type DraftsChangedHint,
  type SessionListHint,
  type SessionListHintIds,
} from "../src/http/session-list-hints";

function fixture(
  authorizeIds: (ids: string[]) => Promise<SessionListHintIds> = async (ids) => ids,
) {
  let listener: ((event: SessionListNotification) => void) | undefined;
  const source: SessionListChangeSource = {
    subscribe(fn) {
      listener = fn;
      fn({ type: "connected" });
      return () => {
        listener = undefined;
      };
    },
    async close() {},
  };
  const frames: (SessionListHint | DraftsChangedHint)[] = [];
  // Inbox hints (1957) travel on their own timer; list tests ignore them.
  const inboxFrames: unknown[] = [];
  const reads: string[][] = [];
  const errors: unknown[] = [];
  const stop = subscribeSessionListHints({
    source,
    workspaceId: "workspace",
    subjectId: "viewer",
    intervalMs: 5,
    authorizeIds: async (ids) => {
      reads.push(ids);
      return await authorizeIds(ids);
    },
    write: async (hint) => {
      if (hint.type === "workspace.inbox.changed") inboxFrames.push(hint);
      else frames.push(hint as SessionListHint | DraftsChangedHint);
    },
    fail: (error) => errors.push(error),
  });
  return {
    frames,
    inboxFrames,
    reads,
    errors,
    stop,
    event: (event: SessionListNotification) => listener?.(event),
    change: (
      sessionId: string | null,
      overrides: Partial<Extract<SessionListNotification, { type: "change" }>["change"]> = {},
    ) =>
      listener?.({
        type: "change",
        change: {
          schema: "public",
          workspaceId: "workspace",
          subjectId: null,
          sessionId,
          all: sessionId === null,
          ...overrides,
        },
      }),
  };
}

function manualFixture(authorizeIds?: (ids: string[]) => Promise<SessionListHintIds>) {
  let tick!: () => void;
  const original = globalThis.setInterval;
  const timer = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
    tick = callback;
    return original(() => {}, 60_000);
  }) as typeof setInterval);
  try {
    return { ...fixture(authorizeIds), tick: () => tick() };
  } finally {
    timer.mockRestore();
  }
}

test("slow authorization retains one coalesced follow-up instead of a queue per timer tick", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const f = manualFixture(async (ids) => {
    if (first) {
      first = false;
      await gate;
    }
    return ids;
  });
  try {
    await waitFor(() => f.frames.length === 1);
    f.change("same");
    f.tick();
    await waitFor(() => f.reads.length === 1);
    for (let i = 0; i < 30; i++) {
      f.change("same");
      f.tick();
    }
    f.change("last");
    f.tick();
    expect(f.reads).toHaveLength(1);
    release();
    await waitFor(() => f.frames.some((frame) => frame.sessionIds?.includes("last")));
    expect(f.reads).toEqual([["same"], ["same", "last"]]);
    expect(f.errors).toEqual([]);
  } finally {
    release();
    f.stop();
  }
});

test("an excessive dirty-ID set becomes one content-free reconciliation", async () => {
  const f = manualFixture();
  try {
    await waitFor(() => f.frames.length === 1);
    for (let i = 0; i < 10_000; i++) f.change(`session-${i}`);
    f.tick();
    await waitFor(() => f.frames.length === 2);
    expect(f.reads).toEqual([]);
    expect(f.frames[1]?.sessionIds).toBeNull();
  } finally {
    f.stop();
  }
});

test("changes during a fast read still wait for the normal flush cadence", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = manualFixture(async (ids) => {
    await gate;
    return ids;
  });
  try {
    await waitFor(() => f.frames.length === 1);
    f.change("first");
    f.tick();
    await waitFor(() => f.reads.length === 1);
    f.change("second");
    release();
    await waitFor(() => f.frames.length >= 2);
    expect(f.reads).toEqual([["first"]]);
    f.tick();
    await waitFor(() => f.frames.length === 3);
    expect(f.reads).toEqual([["first"], ["second"]]);
  } finally {
    release();
    f.stop();
  }
});

test("unsubscribe during authorization prevents the pending write", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = manualFixture(async (ids) => {
    await gate;
    return ids;
  });
  try {
    await waitFor(() => f.frames.length === 1);
    f.change("late");
    f.tick();
    await waitFor(() => f.reads.length === 1);
    f.stop();
    release();
    await gate;
    // Drain the authorization/write promise chain without a timing threshold.
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(f.frames).toHaveLength(1);
  } finally {
    release();
    f.stop();
  }
});

test("idle costs no authorization reads; dirty IDs are coalesced and filtered before emission", async () => {
  const f = fixture(async (ids) => ids.filter((id) => id !== "private"));
  try {
    await waitFor(() => f.frames.length === 1);
    await Bun.sleep(20);
    expect(f.reads).toEqual([]);
    expect(f.frames).toHaveLength(1);
    f.change("other-workspace", { workspaceId: "other" });
    f.change("other-subject", { subjectId: "other" });
    f.change("visible");
    f.change("visible");
    f.change("private");
    await waitFor(() => f.frames.length === 2);
    expect(f.reads).toEqual([["visible", "private"]]);
    expect(f.frames[1]).toMatchObject({ available: true, sessionIds: ["visible"] });
    f.change("private");
    await waitFor(() => f.reads.length === 2);
    await Bun.sleep(10);
    expect(f.frames).toHaveLength(2);
  } finally {
    f.stop();
  }
});

test("changes during authorization survive; loss cancels stale hints and reconnect reconciles", async () => {
  let release: (() => void) | undefined;
  const f = fixture(async (ids) => {
    if (ids.includes("first"))
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return ids;
  });
  try {
    await waitFor(() => f.frames.length === 1);
    f.change("first");
    await waitFor(() => Boolean(release));
    f.change("second");
    release!();
    await waitFor(() => f.frames.length === 3);
    expect(f.frames.slice(1).map((frame) => frame.sessionIds)).toEqual([["first"], ["second"]]);
    release = undefined;
    f.change("first");
    await waitFor(() => Boolean(release));
    f.event({ type: "disconnected" });
    f.change("missed-while-down");
    f.event({ type: "connected" });
    release!();
    await waitFor(() => f.frames.length === 5);
    expect(
      f.frames.slice(3).map(({ available, sessionIds }) => ({ available, sessionIds })),
    ).toEqual([
      { available: false, sessionIds: null },
      { available: true, sessionIds: null },
    ]);
    expect(f.errors).toEqual([]);
  } finally {
    f.stop();
  }
});

test("workspace reconciliation reveals no revoked IDs and unsubscribe releases the consumer", async () => {
  const f = fixture();
  await waitFor(() => f.frames.length === 1);
  f.change("known");
  f.change(null);
  await waitFor(() => f.frames.length === 2);
  expect(f.reads).toEqual([]);
  expect(f.frames[1]?.sessionIds).toBeNull();
  f.stop();
  f.change("late");
  await Bun.sleep(15);
  expect(f.frames).toHaveLength(2);
});

test("Site conversations travel separately so ordinary lists can ignore them", async () => {
  const f = fixture(async (ids) => ({
    sessionIds: ids.filter((id) => !id.startsWith("site-")),
    siteSessionIds: ids.filter((id) => id.startsWith("site-")),
  }));
  try {
    await waitFor(() => f.frames.length === 1);
    f.change("site-a");
    await waitFor(() => f.frames.length === 2);
    expect(f.frames[1]).toEqual({
      type: "workspace.sessions.changed",
      workspaceId: "workspace",
      available: true,
      sessionIds: [],
      siteSessionIds: ["site-a"],
    });
    f.change("plain");
    await waitFor(() => f.frames.length === 3);
    expect(f.frames[2]).toEqual({
      type: "workspace.sessions.changed",
      workspaceId: "workspace",
      available: true,
      sessionIds: ["plain"],
    });
  } finally {
    f.stop();
  }
});

test("a draft change reaches only its author's streams, names no content, and is not a list change", async () => {
  const hints = fixture(async (ids) => ids.filter((id) => id !== "lost-access"));
  await waitFor(() => hints.frames.length === 1);
  hints.frames.length = 0;
  // A colleague's draft in the same workspace: never this viewer's business.
  hints.change("shared-chat", { subjectId: "colleague", all: false, draft: true });
  hints.change("shared-chat", { subjectId: "viewer", all: false, draft: true });
  hints.change("lost-access", { subjectId: "viewer", all: false, draft: true });
  hints.change(null, { subjectId: "viewer", all: false, draft: true });
  await waitFor(() => hints.frames.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(hints.frames).toEqual([
    {
      type: "workspace.drafts.changed",
      workspaceId: "workspace",
      sessionIds: ["shared-chat"],
      newSession: true,
    },
  ]);
  expect(hints.errors).toEqual([]);
  hints.stop();
});

test("a draft change reaches the author promptly, as one hint per burst, without waiting for the list cadence", async () => {
  // The list timer never fires here: only the draft's own short flush can deliver it.
  const hints = manualFixture();
  try {
    await waitFor(() => hints.frames.length === 1);
    hints.frames.length = 0;
    hints.change("chat-a", { subjectId: "viewer", all: false, draft: true });
    hints.change("chat-b", { subjectId: "viewer", all: false, draft: true });
    hints.change(null, { subjectId: "viewer", all: false, draft: true });
    await waitFor(() => hints.frames.length === 1, { timeoutMs: 2_000 });
    await Bun.sleep(300);
    expect(hints.frames).toEqual([
      {
        type: "workspace.drafts.changed",
        workspaceId: "workspace",
        sessionIds: ["chat-a", "chat-b"],
        newSession: true,
      },
    ]);
    hints.change("chat-a", { subjectId: "viewer", all: false, draft: true });
    await waitFor(() => hints.frames.length === 2, { timeoutMs: 2_000 });
    expect(hints.frames[1]).toEqual({
      type: "workspace.drafts.changed",
      workspaceId: "workspace",
      sessionIds: ["chat-a"],
      newSession: false,
    });
    expect(hints.errors).toEqual([]);
  } finally {
    hints.stop();
  }
});

function badgeFixture(visible: (ids: string[]) => boolean, minIntervalMs = 0) {
  let listener: ((event: SessionListNotification) => void) | undefined;
  const source: SessionListChangeSource = {
    subscribe(fn) {
      listener = fn;
      fn({ type: "connected" });
      return () => {
        listener = undefined;
      };
    },
    async close() {},
  };
  const frames: unknown[] = [];
  const frameTimes: number[] = [];
  const checks: Array<string[] | null> = [];
  const stop = subscribeSessionListHints({
    source,
    workspaceId: "workspace",
    subjectId: "viewer",
    intervalMs: 60_000,
    badgeFlushDelayMs: 5,
    badgeMinIntervalMs: minIntervalMs,
    badgeJitterMs: 0,
    authorizeIds: async (ids) => ids,
    authorizeBadgeApps: async (ids) => {
      checks.push(ids);
      return ids !== null && visible(ids);
    },
    write: async (hint) => {
      if ((hint as { type?: string }).type === "workspace.apps.badges.changed") {
        frames.push(hint);
        frameTimes.push(Date.now());
      }
    },
    fail: () => undefined,
  });
  const badge = (appId: string, subjectId: string | null = null) =>
    listener?.({
      type: "change",
      change: {
        schema: "public",
        workspaceId: "workspace",
        subjectId,
        sessionId: null,
        all: false,
        appBadges: appId,
      },
    });
  return { frames, frameTimes, checks, stop, badge };
}

test("app badge changes coalesce into one hint for a viewer who sees the app", async () => {
  const f = badgeFixture((ids) => ids.includes("visible"));
  f.badge("visible");
  f.badge("visible");
  f.badge("hidden");
  await waitFor(() => f.frames.length === 1);
  expect(f.checks).toEqual([["visible", "hidden"]]);
  expect(f.frames).toEqual([{ type: "workspace.apps.badges.changed", workspaceId: "workspace" }]);
  // An app they don't see sends nothing; another person's mute or open neither.
  f.badge("hidden");
  f.badge("visible", "someone-else");
  await waitFor(() => f.checks.length === 2);
  await Bun.sleep(20);
  expect(f.checks[1]).toEqual(["hidden"]);
  expect(f.frames).toHaveLength(1);
  // Their own open or mute on another device does.
  f.badge("visible", "viewer");
  await waitFor(() => f.frames.length === 2);
  f.stop();
});

test("app badge hints to one viewer keep their minimum interval", async () => {
  const f = badgeFixture(() => true, 150);
  f.badge("visible");
  await waitFor(() => f.frames.length === 1);
  f.badge("visible");
  f.badge("visible");
  await waitFor(() => f.frames.length === 2);
  expect(f.frameTimes[1]! - f.frameTimes[0]!).toBeGreaterThanOrEqual(140);
  expect(f.checks).toEqual([["visible"], ["visible"]]);
  f.stop();
});

test("app badge changes never become a session-list hint", async () => {
  const f = fixture();
  f.change(null, { all: false, appBadges: "app" } as never);
  await Bun.sleep(30);
  expect(f.frames).toEqual([
    {
      type: "workspace.sessions.changed",
      workspaceId: "workspace",
      available: true,
      sessionIds: null,
    },
  ]);
  f.stop();
});

function inboxFixture(
  options: {
    minIntervalMs?: number;
    workspaceId?: string;
    connectJitterMs?: number;
    startDisconnected?: boolean;
  } = {},
) {
  let listener: ((event: SessionListNotification) => void) | undefined;
  const source: SessionListChangeSource = {
    subscribe(fn) {
      listener = fn;
      fn({ type: options.startDisconnected ? "disconnected" : "connected" });
      return () => {
        listener = undefined;
      };
    },
    async close() {},
  };
  const inbox: Array<{ hint: unknown; at: number }> = [];
  const other: unknown[] = [];
  const reads: string[][] = [];
  const stop = subscribeSessionListHints({
    source,
    workspaceId: options.workspaceId ?? "workspace",
    subjectId: "viewer",
    intervalMs: 5,
    inboxFlushDelayMs: 5,
    inboxMinIntervalMs: options.minIntervalMs ?? 0,
    inboxConnectJitterMs: options.connectJitterMs ?? 0,
    authorizeIds: async (ids) => {
      reads.push(ids);
      return ids;
    },
    write: async (hint) => {
      if (hint.type === "workspace.inbox.changed") inbox.push({ hint, at: Date.now() });
      else other.push(hint);
    },
    fail: () => undefined,
  });
  const inboxChange = (subjectId: string, workspaceId = "elsewhere") =>
    listener?.({
      type: "change",
      change: {
        schema: "public",
        workspaceId,
        subjectId,
        sessionId: null,
        all: false,
        inbox: true,
      },
    });
  return {
    inbox,
    other,
    reads,
    stop,
    inboxChange,
    event: (e: SessionListNotification) => listener?.(e),
  };
}

test("a stream hints its viewer's inbox when it reconnects, as changes while away were not hinted", async () => {
  const f = inboxFixture();
  // A new stream's app has just read its inbox: no hint.
  await Bun.sleep(30);
  expect(f.inbox).toHaveLength(0);
  // A lost connection hints nothing; the reconnect hints.
  f.event({ type: "disconnected" });
  await Bun.sleep(20);
  expect(f.inbox).toHaveLength(0);
  f.event({ type: "connected" });
  await waitFor(() => f.inbox.length === 1);
  expect(f.inbox[0]!.hint).toEqual({ type: "workspace.inbox.changed", workspaceId: "workspace" });
  f.stop();
});

test("a stream opened while nothing listens hints once listening starts", async () => {
  const f = inboxFixture({ startDisconnected: true });
  await Bun.sleep(20);
  expect(f.inbox).toHaveLength(0);
  // Changes since the app's read went unheard until now.
  f.event({ type: "connected" });
  await waitFor(() => f.inbox.length === 1);
  f.stop();
});

test("the hint on reconnect is spread out, as every stream reconnects at once", async () => {
  const random = spyOn(Math, "random").mockReturnValue(0.5);
  try {
    const f = inboxFixture({ connectJitterMs: 400 });
    f.event({ type: "disconnected" });
    const started = Date.now();
    f.event({ type: "connected" });
    await waitFor(() => f.inbox.length === 1);
    expect(f.inbox[0]!.at - started).toBeGreaterThanOrEqual(190);
    // A change of the viewer's own inbox is not delayed by it.
    f.stop();
    const g = inboxFixture({ connectJitterMs: 0 });
    const changed = Date.now();
    g.inboxChange("viewer");
    await waitFor(() => g.inbox.length === 1);
    expect(g.inbox[0]!.at - changed).toBeLessThan(150);
    g.stop();
  } finally {
    random.mockRestore();
  }
});

test("the viewer's inbox changes in any workspace reach only their streams, coalesced, and are never list changes", async () => {
  const f = inboxFixture();
  // Another person's inbox: nothing, wherever it is.
  f.inboxChange("someone-else", "workspace");
  await Bun.sleep(30);
  expect(f.inbox).toHaveLength(0);
  // The viewer's own, from another workspace, in a burst: one hint.
  f.inboxChange("viewer");
  f.inboxChange("viewer", "workspace");
  f.inboxChange("viewer");
  await waitFor(() => f.inbox.length === 1);
  await Bun.sleep(30);
  expect(f.inbox).toHaveLength(1);
  // An inbox change names no session: no list read and no list hint beyond connect.
  expect(f.reads).toEqual([]);
  expect(f.other).toEqual([
    {
      type: "workspace.sessions.changed",
      workspaceId: "workspace",
      available: true,
      sessionIds: null,
    },
  ]);
  f.stop();
});

test("inbox hints to one stream keep their minimum interval and stop with it", async () => {
  const f = inboxFixture({ minIntervalMs: 150 });
  f.inboxChange("viewer");
  await waitFor(() => f.inbox.length === 1);
  f.inboxChange("viewer");
  f.inboxChange("viewer");
  await waitFor(() => f.inbox.length === 2);
  expect(f.inbox[1]!.at - f.inbox[0]!.at).toBeGreaterThanOrEqual(140);
  f.inboxChange("viewer");
  f.stop();
  await Bun.sleep(200);
  expect(f.inbox).toHaveLength(2);
});
