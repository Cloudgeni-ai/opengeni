import { describe, expect, test } from "bun:test";
import { SessionListCountState, siteGroupsWithCounts } from "../src/session-list-counts";
import type { SessionListCounts, SessionListTreeCount } from "../src/session-list-counts";

const answer = (counts: Partial<SessionListCounts>): SessionListCounts => ({
  after: "2026-01-01T00:00:00.000000Z",
  hiddenSites: "none",
  trees: [],
  changed: [],
  gone: [],
  ...counts,
});

const tree = (id: string, counts: Partial<SessionListTreeCount> = {}): SessionListTreeCount => ({
  channelId: null,
  root: { id },
  descendants: 0,
  children: 0,
  chats: [],
  recent: [],
  ...counts,
});

function stateOf(...trees: SessionListTreeCount[]) {
  const state = new SessionListCountState();
  state.apply(answer({ trees }), "all");
  return state;
}

const named = (...changed: string[]) => ({ after: "limit", changed, trees: [] });

describe("chat list counts", () => {
  test("a new sub-chat counts once, and as a direct one only below the top-level chat", () => {
    const state = stateOf(tree("root", { descendants: 1, children: 1 }));
    const added = (id: string, direct: boolean) => ({
      rootId: "root",
      chat: { id, pauseRevision: null, running: true as const },
      recent: true as const,
      ...(direct ? { direct: true as const } : {}),
    });
    for (let again = 0; again < 2; again += 1)
      expect(
        state.apply(
          answer({ changed: [added("child", true), added("grandchild", false)] }),
          named("child", "grandchild"),
        ),
      ).toEqual(new Set());
    expect(state.treeStats("root")).toMatchObject({
      directChildren: 2,
      totalDescendants: 3,
      runningDescendants: 2,
    });
    expect(state.totals().groups).toMatchObject([{ chats: 1, total: 4, active: 2 }]);
  });

  test("a tree asked for that the answer leaves out is no longer listed", () => {
    const state = stateOf(tree("kept"), tree("left"));
    const request = { after: "limit", changed: [], trees: ["kept", "left"] };
    expect(state.apply(answer({ trees: [tree("kept")] }), request)).toEqual(new Set());
    expect(state.treeStats("left")).toBeNull();
    expect(state.totals().groups).toMatchObject([{ chats: 1, total: 1 }]);
  });

  test("asks for the tree a sub-chat left, or for everything when nobody can say which", () => {
    const chats = [{ id: "child", unread: true as const }];
    const state = stateOf(tree("root", { descendants: 2, children: 2, chats }));
    const gone = (id: string, rootId: string | null) =>
      state.apply(answer({ gone: [{ id, rootId }] }), named(id));
    expect(gone("child", "root")).toEqual(new Set(["root"]));
    expect(gone("child", null)).toEqual(new Set(["root"]));
    expect(gone("quiet child", null)).toBe("all");
    expect(gone("archived child", "archived root")).toEqual(new Set());
    expect(gone("root", null)).toEqual(new Set());
    expect(state.totals().groups).toEqual([]);
  });

  test("asks for a tree whose sub-chats it doesn't know, or whose pause changed", () => {
    const state = stateOf(tree("root", { descendants: 3, children: 3 }));
    const top = (id: string, pauseRevision: number | null, parent: boolean) =>
      state.apply(
        answer({
          changed: [
            {
              rootId: id,
              chat: { id, pauseRevision },
              top: { channelId: null },
              ...(parent ? { parent: true as const } : {}),
            },
          ],
        }),
        named(id),
      );
    expect(top("restored", null, true)).toEqual(new Set(["restored"]));
    expect(top("new", null, false)).toEqual(new Set());
    expect(top("root", null, true)).toEqual(new Set());
    expect(top("root", 7, true)).toEqual(new Set(["root"]));
    const child = { rootId: "unlisted", chat: { id: "child", pauseRevision: null } };
    expect(state.apply(answer({ changed: [child] }), named("child"))).toEqual(
      new Set(["unlisted"]),
    );
  });

  test("asks for the tree of a sub-chat whose pin or pause its own sub-chats take over", () => {
    const state = stateOf(tree("root", { descendants: 2, children: 1 }));
    const child = (count: { pinned?: true; pauseRevision: number | null }, parent = true) =>
      state.apply(
        answer({
          changed: [
            {
              rootId: "root",
              chat: { id: "child", ...count },
              direct: true,
              ...(parent ? { parent: true as const } : {}),
            },
          ],
        }),
        named("child"),
      );
    const again = new Set(["root"]);
    expect(child({ pauseRevision: null })).toEqual(new Set());
    expect(child({ pinned: true, pauseRevision: null })).toEqual(again);
    expect(child({ pinned: true, pauseRevision: null })).toEqual(new Set());
    expect(child({ pauseRevision: null })).toEqual(again);
    expect(child({ pauseRevision: 4 })).toEqual(again);
    expect(child({ pauseRevision: null })).toEqual(again);
    // Nothing below it takes anything over.
    expect(child({ pinned: true, pauseRevision: 5 }, false)).toEqual(new Set());
  });

  test("doesn't ask again for a tree the same answer brings", () => {
    const state = stateOf(tree("root", { descendants: 1, children: 1 }));
    const request = { after: "limit", changed: ["root"], trees: ["root"] };
    const root = { id: "root", pauseRevision: 7 };
    const answered = answer({
      changed: [{ rootId: "root", chat: root, top: { channelId: null }, parent: true }],
      trees: [tree("root", { root, descendants: 1, children: 1 })],
    });
    expect(state.apply(answered, request)).toEqual(new Set());
    expect(state.treeStats("root")).toMatchObject({ pausedDescendants: 1 });
  });

  test("reads everything again when the person hid or restored a Site", () => {
    const state = stateOf(tree("root"));
    expect(state.apply(answer({ hiddenSites: "one" }), named("root"))).toBe("all");
  });

  test("leaves pinned chats out of projects and Sites, and counts who needs the person", () => {
    const state = stateOf(
      tree("pinned", { siteId: "site", root: { id: "pinned", pinned: true }, needsYou: true }),
      tree("conversation", {
        siteId: "site",
        channelId: "project",
        descendants: 2,
        children: 2,
        chats: [
          { id: "asks", needsPerson: true, attentionSince: "2026-01-02T00:00:00.000Z" },
          { id: "pinned child", pinned: true, unread: true },
        ],
      }),
      tree("run 1", { scheduledTaskId: "task" }),
      tree("run 2", { scheduledTaskId: "task" }),
    );
    const { needsYouCount, groups } = state.totals({ foldedChats: true });
    expect(needsYouCount).toBe(2);
    expect(groups).toMatchObject([
      { channelId: "project", chats: 1, foldedChats: 1, total: 2, attention: 1, unread: 0 },
      { channelId: null, chats: 2, foldedChats: 1, total: 2 },
    ]);
    const rows = ["project", null].map((channelId) => ({ siteId: "site", channelId, title: "A" }));
    expect(siteGroupsWithCounts(rows, state)).toMatchObject([
      { title: "A", total: 2, attention: 1, attentionSince: "2026-01-02T00:00:00.000Z" },
      { title: "A", total: 0, attention: 0, attentionSince: null },
    ]);
  });
});
