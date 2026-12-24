import { expect, test } from "bun:test";
import { sessionListEntry, type ChatSession as Session } from "@opengeni/sdk";
import { createSessionListCache, withSessionRow } from "./session-list-cache";

const row = (id: string, patch: Partial<Session> = {}) =>
  ({
    id,
    workspaceId: "work",
    title: id,
    status: "idle",
    parentSessionId: null,
    createdAt: "2026-10-29T09:00:00Z",
    updatedAt: "2026-10-29T09:00:00Z",
    ...patch,
  }) as Session;

test("a chat's fresh row replaces its old one in place, or leads the list when new", () => {
  const lists = { pinned: [row("pinned")], sessions: [row("older"), row("used")] };
  const touched = withSessionRow(lists, row("used", { updatedAt: "2026-10-29T10:00:00Z" }));
  expect(touched.sessions.map((each) => each.id)).toEqual(["older", "used"]);
  expect(touched.sessions[1]!.updatedAt).toBe("2026-10-29T10:00:00Z");
  expect(withSessionRow(lists, row("pinned", { title: "Renamed" })).pinned[0]!.title).toBe(
    "Renamed",
  );
  expect(
    withSessionRow(lists, row("new"), { created: true }).sessions.map((each) => each.id),
  ).toEqual(["new", "older", "used"]);
  // An older chat opened from elsewhere waits for the refresh to place it.
  expect(withSessionRow(lists, row("opened"))).toBe(lists);
  // Sub-agents are reached from their parent, never listed here.
  expect(withSessionRow(lists, row("child", { parentSessionId: "older" }), { created: true })).toBe(
    lists,
  );
});

test("lists below an open chat follow its row as soon as it changes", () => {
  const { cachedLists, rememberLists, rememberSessionRow, subscribeLists } =
    createSessionListCache();
  rememberLists("work", { home: { pinned: [], sessions: [row("older")] } });
  const seen: string[][] = [];
  const stop = subscribeLists("work", (next) =>
    seen.push(next.home?.sessions.map((each) => each.id) ?? []),
  );
  rememberSessionRow(row("new"), { created: true });
  expect(seen).toEqual([["new", "older"]]);
  expect(cachedLists("work").home?.sessions.map((each) => each.id)).toEqual(["new", "older"]);
  // A chat that isn't listed changes nothing and wakes no one.
  rememberSessionRow(row("opened"));
  expect(seen).toHaveLength(1);
  stop();
  rememberSessionRow(row("later"), { created: true });
  expect(seen).toHaveLength(1);
  // A workspace with no list shown yet has nothing to keep current.
  rememberSessionRow(row("elsewhere", { workspaceId: "unseen" }), { created: true });
  expect(cachedLists("unseen")).toEqual({});
});

test("a change to the menu's rows builds on the newest read, not on what was last drawn", () => {
  const { cachedLists, rememberLists, subscribeLists, updateSessions } = createSessionListCache();
  const ids = () => cachedLists("work").sessions?.sessions.map((each) => each.id);
  // Nothing read yet: there are no rows to change.
  updateSessions("work", () => ({ pinned: [], sessions: [row("early")] }));
  expect(ids()).toBeUndefined();
  // The menu's first read shows, then the quieter projects' rows join it.
  rememberLists("work", { sessions: { pinned: [], sessions: [row("busy")] } });
  rememberLists("work", { sessions: { pinned: [], sessions: [row("busy"), row("quiet")] } });
  let drawn: string[] = [];
  let told = 0;
  subscribeLists("work", (next) => {
    told += 1;
    drawn = next.sessions?.sessions.map((each) => each.id) ?? [];
  });
  updateSessions("work", (current) => ({
    ...current,
    sessions: [...current.sessions, row("more")],
  }));
  expect(ids()).toEqual(["busy", "quiet", "more"]);
  expect(drawn).toEqual(["busy", "quiet", "more"]);
  // A change that changes nothing wakes no one.
  updateSessions("work", (current) => current);
  expect(told).toBe(1);
});

test("the menu's rows follow an open chat, keeping what its full session doesn't say", () => {
  const { cachedLists, rememberLists, rememberSessionRow } = createSessionListCache();
  const full = (id: string, patch: Partial<Session> = {}) =>
    row(id, { metadata: {}, titleSource: "user", ...patch } as Partial<Session>);
  const pinned = { ...sessionListEntry(full("pinned")), pinned: true, unread: true };
  rememberLists("work", {
    sessions: { pinned: [pinned], sessions: [sessionListEntry(full("used"))] },
  });
  const rows = () => cachedLists("work").sessions!;
  rememberSessionRow(full("used", { title: "Renamed" }));
  // The row draws the summary's title, so that is what has to change.
  expect(rows().sessions[0]).toMatchObject({ id: "used", displayTitle: "Renamed" });
  rememberSessionRow(full("pinned", { title: "Still pinned" }));
  expect(rows().pinned[0]).toMatchObject({
    displayTitle: "Still pinned",
    pinned: true,
    unread: true,
  });
  // A chat just started joins as a summary row too.
  rememberSessionRow(full("new", { title: "New chat" }), { created: true });
  expect(rows().sessions[0]).toMatchObject({ id: "new", displayTitle: "New chat" });
});
