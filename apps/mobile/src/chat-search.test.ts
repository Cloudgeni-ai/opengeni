import { describe, expect, test } from "bun:test";
import type { ChatSession as Session, Workspace } from "@opengeni/sdk";

import { chatParentTitle, parentsToRead, rankChatSearch } from "./chat-search";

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
