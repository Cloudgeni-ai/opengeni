import { describe, expect, test } from "bun:test";
import type {
  SessionListCounts,
  SessionListEntry,
  SessionListEntryResponse,
  SiteConversationGroup,
} from "@opengeni/sdk";
import { SessionListCountsReader, type SessionListQuery } from "./session-list-counts";

const ROOT_PAGE = {
  includeTotals: true,
  parentSessionId: null,
  archiveStatus: "active",
  siteConversations: "group",
  scheduledRuns: "group",
} as const satisfies SessionListQuery;
const RECENT_MS = 900_000;

type Chat = {
  id: string;
  root: string;
  createdAt: number;
  unread: boolean;
  /** Only used on a top-level chat, for its whole tree. */
  pause: number | null;
  archived: boolean;
};

/** The server's side of the counts, over chats held here. */
class Server {
  now = 10_000_000;
  chats = new Map<string, Chat>();
  siteGroups: SiteConversationGroup[] = [];
  hiddenSites = "none";
  private created = 0;

  add(root?: string): Chat {
    const id = `chat-${++this.created}`;
    const chat = {
      id,
      root: root ?? id,
      createdAt: ++this.now,
      unread: false,
      pause: null,
      archived: false,
    };
    this.chats.set(id, chat);
    return chat;
  }

  roots = () => [...this.chats.values()].filter((chat) => chat.root === chat.id && !chat.archived);
  subChats = (root: string) =>
    [...this.chats.values()].filter((chat) => chat.root === root && chat.id !== root);

  private count(chat: Chat) {
    return { id: chat.id, ...(chat.unread ? { unread: true as const } : {}) };
  }

  private tree(root: Chat, after: number): SessionListCounts["trees"][number] {
    const subChats = this.subChats(root.id);
    return {
      channelId: null,
      root: { ...this.count(root), pauseRevision: root.pause },
      descendants: subChats.length,
      children: subChats.length,
      chats: subChats.filter((chat) => chat.unread).map((chat) => this.count(chat)),
      recent: subChats.filter((chat) => chat.createdAt > after).map((chat) => chat.id),
    };
  }

  answer(query: SessionListQuery): SessionListEntryResponse {
    const { counts: request } = query;
    let counts: SessionListCounts | undefined;
    if (request === "all") {
      const after = this.now - RECENT_MS;
      const trees = this.roots().map((root) => this.tree(root, after));
      counts = {
        after: String(after),
        hiddenSites: this.hiddenSites,
        trees,
        changed: [],
        gone: [],
      };
    } else if (request) {
      const after = Number(request.after);
      counts = {
        after: request.after,
        hiddenSites: this.hiddenSites,
        trees: [],
        changed: [],
        gone: [],
      };
      for (const id of request.trees) {
        const root = this.chats.get(id);
        if (root && !root.archived) counts.trees.push(this.tree(root, after));
      }
      for (const id of request.changed) {
        const chat = this.chats.get(id);
        const root = chat && this.chats.get(chat.root);
        if (!chat || !root || root.archived) {
          counts.gone.push({ id, rootId: chat?.root ?? null });
          continue;
        }
        counts.changed.push({
          rootId: root.id,
          chat: { ...this.count(chat), pauseRevision: root.pause },
          ...(chat === root ? { top: { channelId: null } } : { direct: true as const }),
          ...(this.subChats(id).length ? { parent: true as const } : {}),
          ...(chat.createdAt > after ? { recent: true as const } : {}),
        });
      }
    }
    return {
      projection: "summary",
      pinned: [],
      sessions: this.roots().map((root) => this.row(root, query.treeStats === undefined)),
      nextCursor: null,
      ...(query.includeTotals && !counts ? { totals: this.totals() } : {}),
      ...(counts ? { counts } : {}),
      ...(query.siteConversations === "group" ? { siteGroups: this.siteGroups } : {}),
    };
  }

  row(root: Chat, withTreeStats: boolean): SessionListEntry {
    const row = { id: root.id, parentSessionId: null };
    return (withTreeStats ? { ...row, treeStats: this.treeStats(root) } : row) as SessionListEntry;
  }

  treeStats(root: Chat) {
    const subChats = this.subChats(root.id);
    return {
      directChildren: subChats.length,
      totalDescendants: subChats.length,
      runningDescendants: 0,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: root.pause === null ? 0 : subChats.length,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: subChats.filter((chat) => chat.unread).length,
      activelyWorkingDescendants: 0,
      attentionSince: null,
      truncated: false,
    };
  }

  totals() {
    const listed = [...this.chats.values()].filter((chat) => !this.chats.get(chat.root)!.archived);
    if (!listed.length) return { needsYouCount: 0, groups: [] };
    const roots = this.roots().length;
    const group = {
      channelId: null,
      total: listed.length,
      attention: 0,
      attentionSince: null,
      failed: 0,
      active: 0,
      queued: 0,
      waiting: 0,
      unread: listed.filter((chat) => chat.unread).length,
      activeWork: 0,
      chats: roots,
      foldedChats: roots,
    };
    return { needsYouCount: 0, groups: [group] };
  }
}

/** A window onto `server` that records its requests. */
function connect(server: Server, clock = { now: 0 }) {
  const requests: SessionListQuery[] = [];
  let answer = async (query: SessionListQuery) => server.answer(query);
  const reader = new SessionListCountsReader(
    (query) => {
      requests.push(query);
      return answer(query);
    },
    () => clock.now,
    () => 0,
  );
  reader.setHinted(true);
  return {
    reader,
    requests,
    clock,
    /** Replaces how requests are answered. */
    answerWith: (next: typeof answer) => (answer = next),
    /** The counts asked for since the last call. */
    asked: () => requests.splice(0).map((query) => query.counts),
  };
}

function expectCurrent(page: SessionListEntryResponse, server: Server) {
  expect(page.totals).toEqual(server.totals());
  expect(page.counts).toBeUndefined();
  for (const row of page.sessions)
    expect(row.treeStats).toEqual(server.treeStats(server.chats.get(row.id)!));
}

describe("the counts of a chat list", () => {
  test("come from the chats hints name after one complete read", async () => {
    const server = new Server();
    const root = server.add();
    const child = server.add(root.id);
    server.add();
    const window = connect(server);
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual(["all"]);

    child.unread = true;
    const added = server.add(root.id);
    window.reader.changed([child.id]);
    window.reader.changed([added.id]);
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    const after = expect.any(String);
    expect(window.asked()).toEqual([{ after, changed: [child.id, added.id], trees: [] }]);
    // An answered hint is not asked about again.
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual([{ after, changed: [], trees: [] }]);
  });

  test("read a tree again when its top-level chat changes for all of it", async () => {
    const server = new Server();
    const root = server.add();
    server.add(root.id);
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.asked();
    root.pause = 1;
    window.reader.changed([root.id]);
    // The second request fails: the tree must still be read by the next refresh.
    window.answerWith(async (query) => {
      if (window.requests.length > 1) throw new Error("offline");
      return server.answer(query);
    });
    await expect(window.reader.readRootPage(ROOT_PAGE)).rejects.toThrow("offline");
    window.answerWith(async (query) => server.answer(query));
    window.asked();
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual([{ after: expect.any(String), changed: [], trees: [root.id] }]);
  });

  test("are read completely when a change can't be named", async () => {
    const server = new Server();
    const root = server.add();
    const window = connect(server);
    const refresh = async () => {
      expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
      return window.asked();
    };
    await refresh();

    window.reader.changed(null);
    expect(await refresh()).toEqual(["all"]);
    window.reader.changed(Array.from({ length: 101 }, (_, index) => `chat-x${index}`));
    expect(await refresh()).toEqual(["all"]);
    window.clock.now += 240_000;
    expect(await refresh()).toEqual(["all"]);
    expect(await refresh()).toEqual([{ after: expect.any(String), changed: [], trees: [] }]);
    // A deleted sub-chat that never stood out: nobody can say which tree it was in.
    const child = server.add(root.id);
    window.reader.changed(null);
    await refresh();
    server.now += RECENT_MS * 2;
    window.reader.changed(null);
    await refresh();
    server.chats.delete(child.id);
    window.reader.changed([child.id]);
    expect(await refresh()).toEqual([
      { after: expect.any(String), changed: [child.id], trees: [] },
      "all",
    ]);
    // Another view of the list counts other chats.
    await window.reader.readRootPage({ ...ROOT_PAGE, siteConversations: "include" });
    expect(window.asked()).toEqual(["all"]);
  });

  test("are read completely when the person hid a Site in another window", async () => {
    const server = new Server();
    server.add();
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.asked();
    server.hiddenSites = "one";
    await window.reader.readRootPage(ROOT_PAGE);
    expect(window.asked()).toEqual([{ after: expect.any(String), changed: [], trees: [] }, "all"]);
  });

  test("come from the server on every read while no hints arrive", async () => {
    const server = new Server();
    const root = server.add();
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.requests.splice(0);

    window.reader.setHinted(false);
    server.add(root.id).unread = true;
    const page = { parentSessionId: null };
    for (let poll = 0; poll < 2; poll += 1) {
      server.add();
      expect(await window.reader.readRootPage(ROOT_PAGE)).toEqual(server.answer(ROOT_PAGE));
      expect(await window.reader.readPage(page)).toEqual(server.answer(page));
    }
    expect(window.requests.splice(0)).toEqual([ROOT_PAGE, page, ROOT_PAGE, page]);

    // Nobody named what changed meanwhile.
    window.reader.setHinted(true);
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual(["all"]);
    window.reader.setHinted(true);
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual([{ after: expect.any(String), changed: [], trees: [] }]);
  });

  test("leave other views and older servers alone", async () => {
    const server = new Server();
    const root = server.add();
    const window = connect(server);
    const search = { ...ROOT_PAGE, search: "build" };
    expect(await window.reader.readRootPage(search)).toEqual(server.answer(search));
    await window.reader.readPage({ parentSessionId: null });
    expect(window.requests.splice(0)).toEqual([search, { parentSessionId: null }]);

    const { counts: _counts, treeStats: _treeStats, ...old } = { ...ROOT_PAGE } as SessionListQuery;
    window.answerWith(async () => server.answer(old));
    expect(await window.reader.readRootPage(ROOT_PAGE)).toEqual(server.answer(old));
    const page = await window.reader.readPage({ parentSessionId: null });
    expect(page.sessions[0]!.treeStats).toEqual(server.treeStats(root));
  });

  test("give the other pages their sub-chat summaries, once they cover its hints", async () => {
    const server = new Server();
    const root = server.add();
    const child = server.add(root.id);
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.asked();
    child.unread = true;
    window.reader.changed([child.id]);
    const project = { parentSessionId: null, limit: 4 };
    const order: string[] = [];
    const reading = window.reader.readPage(project).then((page) => {
      order.push("project");
      return page;
    });
    await Bun.sleep(5);
    order.push("root");
    await window.reader.readRootPage(ROOT_PAGE);
    expect((await reading).sessions[0]!.treeStats).toEqual(server.treeStats(root));
    expect(order).toEqual(["root", "project"]);
    expect(window.requests.splice(0)[0]).toEqual({ ...project, treeStats: "children" });

    // Without counts to wait for, the server is asked for the summaries.
    child.unread = false;
    window.reader.changed([child.id]);
    window.answerWith(async (query) => {
      if (query.counts) throw new Error("offline");
      return server.answer(query);
    });
    const failing = window.reader.readPage(project);
    await Bun.sleep(5);
    await expect(window.reader.readRootPage(ROOT_PAGE)).rejects.toThrow("offline");
    expect((await failing).sessions[0]!.treeStats).toEqual(server.treeStats(root));
    expect(window.requests.at(-1)).toEqual(project);
  });

  test("don't mix in what was asked for on top of another complete read", async () => {
    const server = new Server();
    const root = server.add();
    const child = server.add(root.id);
    const window = connect(server);
    const answers: (() => void)[] = [];
    window.answerWith((query) => {
      const page = server.answer(query);
      return new Promise((resolve) => answers.push(() => resolve(page)));
    });
    // The child is new to the first complete read, and no longer to the second.
    server.now = child.createdAt + RECENT_MS - 1;
    const first = window.reader.readRootPage(ROOT_PAGE);
    server.now = child.createdAt + RECENT_MS + 1;
    const second = window.reader.readRootPage(ROOT_PAGE);
    answers[0]!();
    await first;
    window.reader.changed([child.id]);
    const named = window.reader.readRootPage(ROOT_PAGE);
    const complete = { after: String(child.createdAt - 1) };
    expect(window.asked()).toEqual(["all", "all", { ...complete, changed: [child.id], trees: [] }]);
    answers[1]!();
    await second;
    window.answerWith(async (query) => server.answer(query));
    answers[2]!();
    expectCurrent(await named, server);
    expect(window.asked()).toEqual([
      { after: String(child.createdAt + 1), changed: [child.id], trees: [] },
    ]);
  });

  test("are read completely again when a nameless change comes during a complete read", async () => {
    const server = new Server();
    server.add();
    const window = connect(server);
    const answers: (() => void)[] = [];
    window.answerWith((query) => {
      const page = server.answer(query);
      return new Promise((resolve) => answers.push(() => resolve(page)));
    });
    const first = window.reader.readRootPage(ROOT_PAGE);
    server.add();
    window.reader.changed(null);
    answers[0]!();
    await first;
    window.answerWith(async (query) => server.answer(query));
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual(["all", "all"]);
  });

  test("are read completely when an answer asks for too many trees", async () => {
    const server = new Server();
    const roots = Array.from({ length: 101 }, () => server.add().id);
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.asked();
    window.answerWith(async (query) => {
      const page = server.answer(query);
      if (query.counts !== "all")
        page.counts!.gone.push(...roots.map((rootId) => ({ id: `moved from ${rootId}`, rootId })));
      return page;
    });
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    expect(window.asked()).toEqual([{ after: expect.any(String), changed: [], trees: [] }, "all"]);
  });

  test("are read completely when each answer asks for another tree", async () => {
    const server = new Server();
    const roots = [server.add(), server.add()];
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.asked();
    let answered = 0;
    window.answerWith(async (query) => {
      const page = server.answer(query);
      if (page.counts && query.counts !== "all")
        page.counts.gone.push({ id: "moved", rootId: roots[answered++ % 2]!.id });
      return page;
    });
    window.reader.changed([roots[0]!.id]);
    expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    const after = expect.any(String);
    expect(window.asked()).toEqual([
      { after, changed: [roots[0]!.id], trees: [] },
      { after, changed: [], trees: [roots[0]!.id] },
      { after, changed: [], trees: [roots[1]!.id] },
      "all",
    ]);
  });

  test("give a page its sub-chat summaries only when a tree being read again is there", async () => {
    const server = new Server();
    const root = server.add();
    const child = server.add(root.id);
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    let release = () => {};
    window.answerWith(async (query) => {
      const page = server.answer(query);
      if (query.counts && query.counts !== "all" && query.counts.trees.length)
        await new Promise<void>((resolve) => (release = resolve));
      return page;
    });
    server.chats.delete(child.id);
    window.reader.changed([child.id]);
    const refreshing = window.reader.readRootPage(ROOT_PAGE);
    await Bun.sleep(5);
    window.requests.splice(0);
    const project = { parentSessionId: null, limit: 4 };
    const reading = window.reader.readPage(project);
    await Bun.sleep(5);
    release();
    await refreshing;
    expect((await reading).sessions[0]!.treeStats).toEqual(server.treeStats(root));
    expect(window.requests.splice(0)).toEqual([{ ...project, treeStats: "children" }]);
  });

  test("say nothing about archived chats", async () => {
    const server = new Server();
    server.add();
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.requests.splice(0);
    const archived = [{ archiveStatus: "archived" as const }, { archivedOnly: true }];
    for (const query of archived)
      expect(await window.reader.readPage(query)).toEqual(server.answer(query));
    expect(window.requests.splice(0)).toEqual(archived);
  });

  test("give a page its sub-chat summaries when a chat on it isn't counted yet", async () => {
    const server = new Server();
    server.add();
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    // Created since, and its hint has not come.
    const added = server.add();
    const page = await window.reader.readPage({ parentSessionId: null });
    expect(page.sessions.map((row) => row.treeStats)).toEqual(
      server.roots().map((root) => server.treeStats(root)),
    );
    expect(page.sessions.map((row) => row.id)).toContain(added.id);
  });

  test("don't keep a page waiting when an older server answers in between", async () => {
    const server = new Server();
    const root = server.add();
    const window = connect(server);
    await window.reader.readRootPage(ROOT_PAGE);
    window.reader.changed([root.id]);
    const waiting = window.reader.readPage({ parentSessionId: null });
    await Bun.sleep(5);
    window.answerWith(async ({ counts: _counts, treeStats: _treeStats, ...old }) =>
      server.answer(old),
    );
    await window.reader.readRootPage(ROOT_PAGE);
    expect((await waiting).sessions[0]!.treeStats).toEqual(server.treeStats(root));
  }, 2_000);

  test.each(Array.from({ length: 200 }, (_, seed) => seed + 1))(
    "are right however requests, answers and hints overtake each other (seed %i)",
    async (seed) => {
      let state = seed;
      const random = () => {
        state = (Math.imul(state, 48_271) >>> 0) % 2_147_483_647;
        return state / 2_147_483_647;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const server = new Server();
      for (let count = 0; count < 4; count += 1) server.add(server.add().id);
      const window = connect(server);
      // A request sees the server when it is served, and is answered later still.
      const served: (() => void)[] = [];
      const answered: (() => void)[] = [];
      window.answerWith(
        (query) =>
          new Promise((resolve, reject) => {
            served.push(() => {
              const page = server.answer(query);
              const fails = random() < 0.1;
              answered.push(() => (fails ? reject(new Error("offline")) : resolve(page)));
            });
          }),
      );
      const later = async (from: (() => void)[]) => {
        if (from.length) from.splice(Math.floor(random() * from.length), 1)[0]!();
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      };
      const reads: Promise<unknown>[] = [];
      for (let step = 0; step < 300; step += 1) {
        const chat = pick([...server.chats.values()]);
        const root = server.chats.get(chat.root)!;
        const action = Math.floor(random() * 11);
        if (action === 0) chat.unread = !chat.unread;
        if (action === 1) root.pause = root.pause === null ? step : null;
        if (action === 2) root.archived = !root.archived;
        if (action === 3 && server.chats.size > 6 && chat !== root) server.chats.delete(chat.id);
        const changed = action === 1 || action === 2 ? root : chat;
        if (action <= 3) window.reader.changed([changed.id]);
        if (action === 4) window.reader.changed([server.add(root.id).id]);
        if (action === 5) reads.push(window.reader.readRootPage(ROOT_PAGE).catch(() => null));
        if (action > 5) await later(action > 7 ? answered : served);
      }
      while (served.length || answered.length) {
        await later(served);
        await later(answered);
      }
      await Promise.all(reads);
      window.answerWith(async (query) => server.answer(query));
      window.asked();
      expectCurrent(await window.reader.readRootPage(ROOT_PAGE), server);
    },
  );
});
