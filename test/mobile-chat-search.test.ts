import { describe, expect, test } from "bun:test";
import type { Session, Workspace } from "@opengeni/sdk";
import { rankChatSearch, workspacesToSearch } from "../apps/mobile/src/chat-search";

function workspace(id: string, name: string, accountId = "org-a"): Workspace {
  return { id, name, accountId, kind: "shared" } as unknown as Workspace;
}

function chat(id: string, title: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    title,
    parentSessionId: null,
    pinned: false,
    updatedAt: "2026-10-22T10:00:00.000Z",
    ...extra,
  } as unknown as Session;
}

const HERE = workspace("w-here", "Product");
const SIBLING = workspace("w-sibling", "Design");
const OTHER_ORG = workspace("w-other", "Billing", "org-b");
const ALL = [OTHER_ORG, SIBLING, HERE];

describe("workspacesToSearch", () => {
  test("searches this workspace first, then its organization, then the others", () => {
    expect(workspacesToSearch("w-here", ALL)).toEqual(["w-here", "w-sibling", "w-other"]);
  });

  test("prioritizes accessible recent workspaces once and still reaches a never-visited one", () => {
    const many = Array.from({ length: 14 }, (_, index) => workspace(`w-${index}`, `W${index}`));
    const searched = workspacesToSearch("w-0", many, ["gone", "w-12", "w-12", "w-0", "w-2"]);
    expect(searched.slice(0, 4)).toEqual(["w-0", "w-12", "w-2", "w-1"]);
    expect(searched).toHaveLength(14);
    expect(searched.at(-1)).toBe("w-13");
    expect(workspacesToSearch("w-here", ALL, [OTHER_ORG.id])).toEqual([
      HERE.id,
      OTHER_ORG.id,
      SIBLING.id,
    ]);
  });
});

describe("rankChatSearch", () => {
  test("finds chats in other workspaces, ranked just below an equal match here", () => {
    const result = rankChatSearch({
      query: "deploy",
      currentWorkspaceId: "w-here",
      local: [chat("a", "Deploy checklist")],
      remote: [
        { row: chat("b", "Deploy checklist"), workspaceId: "w-other" },
        { row: chat("c", "Deploy notes, weekly"), workspaceId: "w-sibling" },
      ],
      workspaces: ALL,
    });
    expect(result.chats.map((hit) => [hit.session.id, hit.workspaceId])).toEqual([
      ["a", "w-here"],
      ["b", "w-other"],
      ["c", "w-sibling"],
    ]);
  });

  test("lists matching workspaces to switch to, never the current one", () => {
    const result = rankChatSearch({
      query: "des",
      currentWorkspaceId: "w-here",
      local: [],
      remote: [],
      workspaces: ALL,
    });
    expect(result.workspaces.map((each) => each.id)).toEqual(["w-sibling"]);
    expect(
      rankChatSearch({
        query: "prod",
        currentWorkspaceId: "w-here",
        local: [],
        remote: [],
        workspaces: ALL,
      }).workspaces,
    ).toEqual([]);
  });

  test("keeps the server's first-message matches and lists sub-agent chats apart", () => {
    const result = rankChatSearch({
      query: "invoice",
      currentWorkspaceId: "w-here",
      local: [chat("child", "Invoice worker", { parentSessionId: "parent" } as Partial<Session>)],
      remote: [{ row: chat("d", "Untitled chat"), workspaceId: "w-other" }],
      workspaces: ALL,
    });
    expect(result.chats.map((hit) => hit.session.id)).toEqual(["d"]);
    expect(result.subagentChats.map((hit) => hit.session.id)).toEqual(["child"]);
  });

  test("an empty query shows nothing", () => {
    expect(
      rankChatSearch({
        query: "  ",
        currentWorkspaceId: "w-here",
        local: [chat("a", "Anything")],
        remote: [],
        workspaces: ALL,
      }),
    ).toEqual({ chats: [], subagentChats: [], workspaces: [] });
  });
});
