import { describe, expect, test } from "bun:test";
import type { ChatSession as Session, Workspace } from "@opengeni/sdk";

import { chatParentTitle, parentsToRead, rankChatSearch, workspacesToSearch } from "./chat-search";
import { ChatDirectory, searchTitle } from "./chat-directory";
import { createSessionListCache } from "./session-list-cache";
import { createHydratedPersistenceAdapter } from "../../../packages/react-native/src/adapters";

/*
 * The phone's chat search dropped every sub-agent chat, so a sub-agent chat
 * that web ⌘K finds could not be found on the phone at all. It now lists them
 * as the web does: below the chats, each saying which chat it is in.
 */
const HERE = "11111111-1111-4111-8111-111111111111";
const ELSEWHERE = "22222222-2222-4222-8222-222222222222";

function chat(id: string, title: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    workspaceId: HERE,
    title,
    titleSource: "user",
    status: "idle",
    parentSessionId: null,
    pinned: false,
    archived: false,
    updatedAt: "2026-12-01T10:00:00.000Z",
    ...extra,
  } as unknown as Session;
}

const workspaces = [
  { id: HERE, name: "Product", accountId: "org" },
  { id: ELSEWHERE, name: "Operations", accountId: "org" },
] as unknown as Workspace[];

const lead = chat("lead", "Release lead");

describe("phone chat search", () => {
  test("loaded chats match immediately, but only real visits set priority and survive restart", async () => {
    const disk = new Map<string, string>();
    const storage = (account: string) =>
      createHydratedPersistenceAdapter(
        {
          getAllKeys: async () => [...disk.keys()],
          multiGet: async (keys) => keys.map((key) => [key, disk.get(key) ?? null] as const),
          setItem: async (key, value) => {
            disk.set(key, value);
          },
          removeItem: async (key) => {
            disk.delete(key);
          },
        },
        account,
      );
    const first = storage("one");
    const lists = createSessionListCache(first);
    await first.hydrate();
    const opened = chat("opened", "Invoices", {
      workspaceId: ELSEWHERE,
      initialMessage: "not on disk",
    });
    lists.rememberLists(ELSEWHERE, {
      home: { pinned: [], sessions: [chat("home", "Invoices home", { workspaceId: ELSEWHERE })] },
    });
    lists.rememberSessionRow(opened, { focused: true });
    lists.rememberSessionRow(chat("background", "Invoices in background"), { focused: false });
    lists.directory.remember([chat("result", "Invoices result")]);
    const search = (directory: ChatDirectory) =>
      rankChatSearch({
        directory,
        currentWorkspaceId: HERE,
        workspaces,
        query: "invoices",
        local: [chat("here", "Invoices")],
        remote: [],
      }).chats.map((hit) => hit.session.id);
    expect(search(lists.directory)).toEqual(["opened", "here", "result", "background", "home"]);
    expect(lists.directory.recentWorkspaces).toEqual([ELSEWHERE]);
    lists.directory.visit(
      chat("pending", "New conversation", {
        titleSource: null,
        initialMessage: "not on disk either",
      }),
    );
    await first.flush();
    expect([...disk.values()].join()).not.toContain("not on disk");
    const second = storage("two");
    await second.hydrate();
    const otherAccount = createSessionListCache(second);
    expect(otherAccount.cachedLists(ELSEWHERE)).toEqual({});
    expect(search(otherAccount.directory)).toEqual(["here"]);
    const restarted = storage("one");
    await restarted.hydrate();
    const restored = createSessionListCache(restarted).directory;
    expect(search(restored)).toEqual(["opened", "here"]);
    expect(restored.rows.size).toBe(1);
    expect(restored.recentWorkspaces).toEqual([ELSEWHERE]);
    await restarted.invalidate();
    restored.visit(chat("late", "After sign-out"));
    await restarted.flush();
    expect(disk.size).toBe(0);
  });

  test("a rename replaces the remembered match once and inaccessible workspaces disappear", () => {
    const directory = new ChatDirectory();
    const older = chat("a", "Old title", { workspaceId: ELSEWHERE });
    directory.visit(older);
    const latest = {
      ...older,
      title: "Revised plan",
      displayTitle: "Revised plan",
      archived: true,
      updatedAt: "2026-12-02T10:00:00Z",
    };
    directory.remember([latest]);
    directory.remember([older]);
    const input = {
      query: "revised",
      directory,
      local: [],
      remote: [{ row: latest, workspaceId: ELSEWHERE }],
      workspaces,
      currentWorkspaceId: HERE,
    };
    const hits = rankChatSearch(input).chats;
    expect(hits).toHaveLength(1);
    expect(searchTitle(hits[0]!.session)).toBe("Revised plan");
    expect(hits[0]!.session.archived).toBe(true);
    expect(rankChatSearch({ ...input, query: "old", remote: [] }).chats).toEqual([]);
    expect(
      rankChatSearch({ ...input, query: "old", remote: [{ row: older, workspaceId: ELSEWHERE }] })
        .chats,
    ).toEqual([]);
    const remaining = workspaces.slice(0, 1);
    expect(rankChatSearch({ ...input, workspaces: remaining }).chats).toEqual([]);
    expect(workspacesToSearch(HERE, remaining, directory.recentWorkspaces)).toEqual([HERE]);
  });

  test("a bad saved list does not block search; only the latest 50 visits are restored", () => {
    let value = "bad json";
    const storage = {
      getItem: () => value,
      setItem: (_key: string, text: string) => {
        value = text;
      },
    };
    const directory = new ChatDirectory(storage);
    for (let i = 0; i < 55; i++) directory.visit(chat(String(i), `Notes ${i}`));
    directory.visit(chat("20", "Renamed"));
    const restored = new ChatDirectory(storage);
    expect(restored.recent.slice(0, 2)).toEqual(["20", "54"]);
    expect(restored.recent.length).toBe(50);
    expect(searchTitle(restored.rows.get("20")!)).toBe("Renamed");
    expect(restored.rows.has("4")).toBe(false);
  });
  test("a sub-agent chat the server finds lists below the chats", () => {
    const workers = [1, 2, 3, 4].map((index) =>
      chat(`worker-${index}`, `Deploy worker ${index}`, {
        parentSessionId: "lead",
        updatedAt: `2026-12-01T1${index}:00:00.000Z`,
      }),
    );
    const results = rankChatSearch({
      query: "deploy",
      currentWorkspaceId: HERE,
      local: [lead],
      remote: [
        { row: chat("checklist", "Deploy checklist"), workspaceId: HERE },
        ...workers.map((row) => ({ row, workspaceId: HERE })),
      ],
      workspaces,
    });
    expect(results.chats.map((hit) => hit.session.id)).toEqual(["checklist"]);
    // At most three, most recently active first, as web ⌘K lists them.
    expect(results.subagentChats.map((hit) => hit.session.id)).toEqual([
      "worker-4",
      "worker-3",
      "worker-2",
    ]);
    expect(results.subagentChats[0]!.workspaceId).toBe(HERE);
  });

  test("a sub-agent chat found only on the server is still found", () => {
    const results = rankChatSearch({
      query: "invoice",
      currentWorkspaceId: HERE,
      local: [],
      remote: [
        {
          row: chat("worker", "Invoice export", { parentSessionId: "billing" }),
          workspaceId: HERE,
        },
      ],
      workspaces,
    });
    expect(results.chats).toEqual([]);
    expect(results.subagentChats.map((hit) => hit.session.id)).toEqual(["worker"]);
  });

  test("a pinned sub-agent chat lists with the chats, as one of the person's own", () => {
    const triage = chat("triage", "Triage bot", { parentSessionId: "lead", pinned: true });
    const results = rankChatSearch({
      query: "triage",
      currentWorkspaceId: HERE,
      local: [triage, lead],
      remote: [],
      workspaces,
    });
    expect(results.chats.map((hit) => hit.session.id)).toEqual(["triage"]);
    expect(results.subagentChats).toEqual([]);
  });

  test("archived chats are found too, below the active ones", () => {
    const results = rankChatSearch({
      query: "notes",
      currentWorkspaceId: HERE,
      local: [],
      remote: [
        { row: chat("old", "Release notes", { archived: true }), workspaceId: HERE },
        { row: chat("new", "Release notes v2"), workspaceId: ELSEWHERE },
      ],
      workspaces,
    });
    expect(results.chats.map((hit) => [hit.session.id, hit.workspaceId])).toEqual([
      ["new", ELSEWHERE],
      ["old", HERE],
    ]);
  });

  test("each sub-agent chat names its parent; unknown parents are read once per workspace", () => {
    const known = new Map([["lead", "Release lead"]]);
    const hits = [
      { session: chat("a", "Fix flaky test", { parentSessionId: "lead" }), workspaceId: HERE },
      { session: chat("b", "Invoice export", { parentSessionId: "billing" }), workspaceId: HERE },
      { session: chat("c", "Invoice import", { parentSessionId: "billing" }), workspaceId: HERE },
      { session: chat("d", "Rotate keys", { parentSessionId: "ops" }), workspaceId: ELSEWHERE },
      { session: chat("e", "Asked before", { parentSessionId: "gone" }), workspaceId: HERE },
      { session: lead, workspaceId: HERE },
    ];
    expect(chatParentTitle(hits[0]!.session, known)).toBe("Release lead");
    expect(chatParentTitle(lead, known)).toBeUndefined();
    expect([...parentsToRead(hits, known, new Set(["gone"]))]).toEqual([
      [HERE, ["billing"]],
      [ELSEWHERE, ["ops"]],
    ]);
  });
});
