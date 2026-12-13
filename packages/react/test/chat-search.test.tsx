import { describe, expect, test } from "bun:test";
import type { SessionListPageOptions } from "@opengeni/sdk";

import {
  chatParentPageOptions,
  chatSearchRequests,
  hasRealChatMatch,
  pickChatSearchResults,
  scoreChatSearch,
  useServerChatSearch,
  type ChatSearchCandidate,
  type ChatSearchPageLoader,
} from "../src/chat-search";
import { flush, registerDom, renderHook } from "./render-hook";

/*
 * Chat search is one module for the web command menu and the phone app's
 * chats menu. The phone used to search top-level chats only and drop every
 * sub-agent chat, so a sub-agent chat the web found was missing on the phone.
 */
registerDom();

type Row = { id: string; parentSessionId: string | null };

describe("server searches", () => {
  test("this workspace's top-level chats, every chat in it, then a few from each other workspace", () => {
    expect(chatSearchRequests(["here", "a", "b"])).toEqual([
      { workspaceId: "here", limit: 20, topLevel: true },
      { workspaceId: "here", limit: 10, topLevel: false },
      { workspaceId: "a", limit: 6, topLevel: true },
      { workspaceId: "b", limit: 6, topLevel: true },
    ]);
    expect(chatSearchRequests([])).toEqual([]);
  });

  test("parents are read by id, archived ones and Site conversations included", () => {
    const signal = new AbortController().signal;
    expect(chatParentPageOptions(["p1", "p2"], signal)).toEqual({
      sessionIds: ["p1", "p2"],
      archiveStatus: "all",
      siteConversations: "include",
      limit: 2,
      signal,
    });
  });

  test("the hook asks every search at once and gathers the matches, sub-agent chats included", async () => {
    const calls: Array<{ workspaceId: string; options: SessionListPageOptions }> = [];
    const loadPage: ChatSearchPageLoader<Row> = async (workspaceId, options) => {
      calls.push({ workspaceId, options });
      if (workspaceId === "broken") throw new Error("unavailable");
      if (options.parentSessionId === null) {
        return { pinned: [], sessions: [{ id: `${workspaceId}-top`, parentSessionId: null }] };
      }
      return { pinned: [], sessions: [{ id: "worker", parentSessionId: "here-top" }] };
    };
    const pages: string[][] = [];
    const view = await renderHook(
      (query: string) =>
        useServerChatSearch(loadPage, ["here", "broken", "elsewhere"], query, {
          onPage: (rows) => pages.push(rows.map((row) => row.id)),
        }),
      "deploy",
    );
    await flush(200);
    expect(
      calls.map((call) => [
        call.workspaceId,
        call.options.search,
        call.options.archiveStatus,
        "parentSessionId" in call.options ? call.options.parentSessionId : "any",
        call.options.limit,
      ]),
    ).toEqual([
      ["here", "deploy", "all", null, 20],
      ["here", "deploy", "all", "any", 10],
      ["broken", "deploy", "all", null, 6],
      ["elsewhere", "deploy", "all", null, 6],
    ]);
    expect(view.result.current.query).toBe("deploy");
    expect(view.result.current.loading).toBe(false);
    expect(
      view.result.current.matches.map((match) => [match.workspaceId, match.row.id]).sort(),
    ).toEqual([
      ["elsewhere", "elsewhere-top"],
      ["here", "here-top"],
      ["here", "worker"],
    ]);
    expect(pages.flat().sort()).toEqual(["elsewhere-top", "here-top", "worker"]);
    await view.unmount();
  });

  test("a busy or failed workspace cannot hide the tail, and cancellation stops queued work", async () => {
    const requests: string[] = [];
    const pending: Array<() => void> = [];
    const ids = Array.from({ length: 14 }, (_, index) => `w${index}`);
    const loadPage: ChatSearchPageLoader<Row> = (id) => {
      requests.push(id);
      return new Promise((resolve, reject) =>
        pending.push(() => {
          if (id === "w1") reject(new Error("unavailable"));
          else resolve({ sessions: [{ id, parentSessionId: null }] });
        }),
      );
    };
    const view = await renderHook<ReturnType<typeof useServerChatSearch<Row>>, string>(
      (query) => useServerChatSearch(loadPage, ids, query),
      "notes",
    );
    await flush(180);
    expect(requests).toEqual(["w0", ...ids.slice(0, 10)]);
    // Leave both reads of the current workspace hanging. The last workspace
    // should already be visible when its page arrives.
    pending.slice(2, 6).forEach((done) => done());
    await flush();
    expect(requests).toEqual(["w0", ...ids]);
    pending.at(-1)!();
    await flush();
    expect(view.result.current.matches.some((match) => match.workspaceId === "w13")).toBe(true);
    expect(view.result.current.loading).toBe(true);
    await view.rerender("second");
    await flush(180);
    await view.rerender("");
    pending.forEach((done) => done());
    await flush();
    expect(requests).toHaveLength(15 + 11);
    expect(view.result.current).toEqual({ query: "", loading: false, matches: [] });
    await view.unmount();
  });

  test("a new query aborts the last one's searches and an empty one asks nothing", async () => {
    const signals: AbortSignal[] = [];
    const loadPage: ChatSearchPageLoader<Row> = (_workspaceId, options) => {
      signals.push(options.signal!);
      return new Promise(() => {});
    };
    const view = await renderHook<ReturnType<typeof useServerChatSearch<Row>>, string>(
      (query) => useServerChatSearch(loadPage, ["here"], query),
      "first",
    );
    await flush(200);
    expect(signals).toHaveLength(2);
    await view.rerender("second");
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await view.rerender(" ");
    await flush(200);
    expect(signals).toHaveLength(2);
    expect(view.result.current).toEqual({ query: "", matches: [], loading: false });
    await view.unmount();
  });
});

describe("ranking", () => {
  const chat = (overrides: Partial<ChatSearchCandidate>): ChatSearchCandidate => ({
    title: "",
    parentId: null,
    pinned: false,
    archived: false,
    updatedAt: 0,
    elsewhere: false,
    serverMatched: false,
    ...overrides,
  });
  const scored = (entries: Array<[string, Partial<ChatSearchCandidate>]>, query: string) =>
    entries.flatMap(([id, overrides]) => scoreChatSearch(id, chat(overrides), query) ?? []);

  test("sub-agent chats list on their own, a few, most recently active first; a pinned one lists with the chats", () => {
    const matches = scored(
      [
        ["checklist", { title: "Deploy checklist" }],
        ["w1", { title: "Deploy worker 1", parentId: "lead", updatedAt: 1 }],
        ["w2", { title: "Deploy worker 2", parentId: "lead", updatedAt: 2 }],
        ["w3", { title: "Deploy worker 3", parentId: "lead", updatedAt: 3 }],
        ["w4", { title: "Deploy worker 4", parentId: "lead", updatedAt: 4 }],
        ["triage", { title: "Deploy triage", parentId: "lead", pinned: true }],
      ],
      "deploy",
    );
    const picked = pickChatSearchResults(matches, {
      realMatch: hasRealChatMatch(matches),
      limit: 8,
    });
    expect(picked.chats.map((match) => match.item)).toEqual(["triage", "checklist"]);
    expect(picked.subagentChats.map((match) => match.item)).toEqual(["w4", "w3", "w2"]);
  });

  test("archived and elsewhere title matches sink; a server match on the first message lists last", () => {
    const matches = scored(
      [
        ["body", { title: "Weekly notes", serverMatched: true }],
        ["title", { title: "Invoice export" }],
        ["archived", { title: "Invoice archive", archived: true }],
        ["elsewhere", { title: "Invoice export", elsewhere: true }],
        ["nothing", { title: "Weekly notes" }],
      ],
      "invoice",
    );
    const picked = pickChatSearchResults(matches, { realMatch: true, limit: 8 });
    expect(picked.chats.map((match) => match.item)).toEqual([
      "title",
      "elsewhere",
      "archived",
      "body",
    ]);
  });

  test("letters-in-order guesses show only when nothing really matches, never as sub-agent chats", () => {
    const loose = scored(
      [
        ["guess", { title: "Keyboard shortcuts" }],
        ["worker", { title: "Keyboard shortcuts worker", parentId: "lead" }],
      ],
      "kbsh",
    );
    expect(hasRealChatMatch(loose)).toBe(false);
    const picked = pickChatSearchResults(loose, { realMatch: false, limit: 8 });
    expect(picked.chats.map((match) => match.item)).toEqual(["guess"]);
    expect(picked.subagentChats).toEqual([]);
    expect(pickChatSearchResults(loose, { realMatch: true, limit: 8 }).chats).toEqual([]);
  });
});
