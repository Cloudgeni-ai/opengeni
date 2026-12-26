import { describe, expect, test } from "bun:test";
import { sessionListQuery, sessionProjectChatsQuery } from "../src/routes/sessions/list-query";

describe("project chats query", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

  test("takes 1 to 40 projects, each once, and 1 to 5 chats of each", () => {
    expect(sessionProjectChatsQuery({ channelIds: id(171) })).toEqual({
      channelIds: [id(171)],
      limit: 5,
    });
    expect(
      sessionProjectChatsQuery({
        channelIds: `${id(171)},${id(1)},${id(171).toUpperCase()}`,
        limit: "4",
      }),
    ).toEqual({ channelIds: [id(171), id(1)], limit: 4 });
    const forty = Array.from({ length: 40 }, (_, index) => id(index));
    expect(sessionProjectChatsQuery({ channelIds: forty.join(",") }).channelIds).toEqual(forty);
    for (const query of [
      {},
      { channelIds: "" },
      { channelIds: `${id(1)},` },
      { channelIds: "project-1" },
      { channelIds: [...forty, id(40)].join(",") },
      { channelIds: id(1), limit: "0" },
      { channelIds: id(1), limit: "6" },
      { channelIds: id(1), limit: "1.5" },
      { channelIds: id(1), limit: "many" },
    ])
      expect(() => sessionProjectChatsQuery(query as Record<string, string>)).toThrow();
  });
});

describe("session list sorting and archive query", () => {
  test("validates root totals and acknowledges attention as a page filter", () => {
    expect(
      sessionListQuery({ parentSessionId: "null", includeTotals: "true", needsYouOnly: "true" }),
    ).toMatchObject({ includeTotals: true, needsYouOnly: true, hasPageFilters: true });
    expect(sessionListQuery({ search: "child", needsYouOnly: "true" }).needsYouOnly).toBe(true);
    expect(sessionListQuery({ pinsOnly: "true", includeTotals: "true" }).includeTotals).toBe(true);
    for (const query of [
      { includeTotals: "true" },
      { needsYouOnly: "1" },
      { includeTotals: "yes" },
    ])
      expect(() => sessionListQuery(query)).toThrow();
    expect(() => sessionListQuery({ needsYouOnly: "true" }, false)).toThrow();
  });

  test("lets the console rail include or group Site conversations", () => {
    const siteId = "00000000-0000-4000-8000-000000000001";
    expect(
      sessionListQuery({ parentSessionId: "null", siteConversations: "group" }).siteConversations,
    ).toBe("group");
    for (const query of [
      { siteConversations: "include" },
      { pinsOnly: "true", siteConversations: "include" },
      { parentSessionId: siteId, siteConversations: "include" },
    ])
      expect(sessionListQuery(query).siteConversations).toBe("include");
    expect(sessionListQuery({}).siteConversations).toBeUndefined();
    for (const query of [
      { siteConversations: "all" },
      { siteConversations: "group" },
      { parentSessionId: siteId, siteConversations: "group" },
      { parentSessionId: "null", pinsOnly: "true", siteConversations: "group" },
      { parentSessionId: "null", archiveStatus: "archived", siteConversations: "group" },
      { parentSessionId: "null", archivedOnly: "true", siteConversations: "group" },
      { originSiteId: siteId, siteConversations: "include" },
      { siteAccessId: siteId, siteConversations: "include" },
    ])
      expect(() => sessionListQuery(query)).toThrow();
    expect(
      sessionListQuery({
        parentSessionId: "null",
        archiveStatus: "all",
        siteConversations: "group",
      }).siteConversations,
    ).toBe("group");
    expect(() => sessionListQuery({ siteConversations: "include" }, false)).toThrow();
  });

  test("folds automation runs on a page and filters by one automation", () => {
    const taskId = "00000000-0000-4000-8000-0000000000aa";
    expect(sessionListQuery({ parentSessionId: "null", scheduledRuns: "group" })).toMatchObject({
      scheduledRuns: "group",
      // Folding changes the page's shape, not which sessions match.
      hasPageFilters: false,
    });
    // Any page can fold: flat pages list runs as top-level rows too.
    expect(sessionListQuery({ scheduledRuns: "group", search: "review" }).scheduledRuns).toBe(
      "group",
    );
    expect(sessionListQuery({}).scheduledRuns).toBeUndefined();
    for (const value of ["include", "true", ""])
      expect(() => sessionListQuery({ scheduledRuns: value })).toThrow();
    // Only a page carries the receipt that says it folded.
    expect(() => sessionListQuery({ scheduledRuns: "group" }, false)).toThrow();

    expect(sessionListQuery({ scheduledTaskId: taskId })).toMatchObject({
      scheduledTaskId: taskId,
      hasPageFilters: true,
    });
    expect(() => sessionListQuery({ scheduledTaskId: "" })).toThrow();
    expect(() => sessionListQuery({ scheduledTaskId: "x".repeat(257) })).toThrow();
    // Automation ids are UUIDs; anything else (a NUL byte included) is a 400.
    expect(() => sessionListQuery({ scheduledTaskId: "task-1" })).toThrow();
    expect(() => sessionListQuery({ scheduledTaskId: `${taskId}\u0000` })).toThrow();
    // Only a page echoes the filter that says it was applied.
    expect(() => sessionListQuery({ scheduledTaskId: taskId }, false)).toThrow();
    expect(() => sessionListQuery({ pinsOnly: "true", scheduledTaskId: taskId })).toThrow();
  });

  test("filters by a creator's subject id with or without its frozen kind", () => {
    const subjectId = "api_key:7dbccefa-3591-437a-81d2-6319352f124d";
    expect(sessionListQuery({ createdBySubjectId: subjectId })).toMatchObject({
      createdBy: { subjectId },
      hasPageFilters: true,
    });
    expect(sessionListQuery({ createdBySubjectId: subjectId }).createdBy).not.toHaveProperty(
      "kind",
    );
    expect(
      sessionListQuery({ createdByKind: "service", createdBySubjectId: subjectId }).createdBy,
    ).toEqual({ kind: "service", subjectId });
    for (const query of [
      { createdByKind: "service" },
      { createdByKind: "robot", createdBySubjectId: subjectId },
      { createdBySubjectId: " " },
    ])
      expect(() => sessionListQuery(query)).toThrow();
  });

  test("accepts Only mine as a page filter", () => {
    expect(sessionListQuery({ parentSessionId: "null", mineOnly: "true" })).toMatchObject({
      mineOnly: true,
      hasPageFilters: true,
    });
    expect(sessionListQuery({ mineOnly: "false" })).toMatchObject({
      mineOnly: false,
      hasPageFilters: false,
    });
    expect(() => sessionListQuery({ mineOnly: "yes" })).toThrow();
    expect(() => sessionListQuery({ mineOnly: "true" }, false)).toThrow();
  });

  test("selects at most 200 session ids as a page filter", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    expect(
      sessionListQuery({ sessionIds: `${id(1)},${id(2)},${id(1)}`, search: "fix" }),
    ).toMatchObject({ sessionIds: [id(1), id(2)], search: "fix", hasPageFilters: true });
    expect(sessionListQuery({ sessionIds: id(1).toUpperCase() }).sessionIds).toEqual([id(1)]);
    expect(
      sessionListQuery({ sessionIds: Array.from({ length: 200 }, (_, n) => id(n)).join(",") })
        .sessionIds,
    ).toHaveLength(200);
    expect(sessionListQuery({}).sessionIds).toBeUndefined();
    for (const query of [
      { sessionIds: "" },
      { sessionIds: `${id(1)},` },
      { sessionIds: "not-a-session" },
      { sessionIds: Array.from({ length: 201 }, (_, n) => id(n)).join(",") },
      { sessionIds: id(1), pinsOnly: "true" },
    ])
      expect(() => sessionListQuery(query)).toThrow();
    expect(() => sessionListQuery({ sessionIds: id(1) }, false)).toThrow();
  });

  test("reads counts of all chats or of the named ones, only beside totals", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const root = { parentSessionId: "null", includeTotals: "true" };
    expect(sessionListQuery(root)).toMatchObject({ counts: undefined, treeStats: undefined });
    expect(sessionListQuery({ ...root, counts: "all", treeStats: "children" })).toMatchObject({
      counts: "all",
      treeStats: "children",
      includeTotals: true,
    });
    const after = "2026-01-01T00:00:00.123456Z";
    const changed = { ...root, counts: "changed", countsAfter: after };
    expect(sessionListQuery(changed).counts).toEqual({ after, changed: [], trees: [] });
    expect(
      sessionListQuery({
        ...changed,
        countsChanged: `${id(1)},${id(2)},${id(1)}`,
        countsTrees: id(3),
      }).counts,
    ).toEqual({ after, changed: [id(1), id(2)], trees: [id(3)] });
    const ids = (count: number) => Array.from({ length: count }, (_, n) => id(n)).join(",");
    expect(sessionListQuery({ ...changed, countsChanged: ids(200) }).counts).toBeDefined();
    for (const query of [
      { parentSessionId: "null", counts: "all" },
      { ...root, counts: "some" },
      { ...root, counts: "changed" },
      { ...changed, countsAfter: "yesterday" },
      { ...changed, countsChanged: "not-a-session" },
      { ...changed, countsChanged: ids(200), countsTrees: id(300) },
      { ...root, treeStats: "all" },
    ])
      expect(() => sessionListQuery(query)).toThrow();
  });

  test("accepts each sorting/archive mode and retains legacy defaults", () => {
    for (const sortBy of ["name", "createdAt", "updatedAt"]) {
      for (const archiveStatus of ["active", "archived", "all"]) {
        expect(sessionListQuery({ sortBy, archiveStatus })).toMatchObject({
          sortBy,
          archiveStatus,
        });
      }
    }
    // The Archived view sorts by archive date by default.
    expect(sessionListQuery({ sortBy: "archivedAt", archiveStatus: "archived" })).toMatchObject({
      sortBy: "archivedAt",
      archiveStatus: "archived",
    });
    expect(sessionListQuery({ sortBy: "archivedAt", archivedOnly: "true" }).sortBy).toBe(
      "archivedAt",
    );
    expect(sessionListQuery({ archivedOnly: "true" })).toMatchObject({
      archivedOnly: true,
      sortBy: undefined,
    });
    expect(
      sessionListQuery({ archivedOnly: "true", archiveStatus: "archived" }).archiveStatus,
    ).toBe("archived");
  });

  test("rejects invalid modes, contradictory aliases and archived pins", () => {
    for (const query of [
      { sortBy: "archivedAt" },
      { sortBy: "archivedAt", archiveStatus: "active" },
      { sortBy: "archivedAt", archiveStatus: "all" },
      { sortBy: "" },
      { archiveStatus: "idle" },
      { archiveStatus: "all", archivedOnly: "true" },
      { archiveStatus: "active", archivedOnly: "true" },
      { archiveStatus: "archived", pinsOnly: "true" },
      { includePinned: "0" },
      { includePinned: "false", pinsOnly: "true" },
    ])
      expect(() => sessionListQuery(query)).toThrow();
  });

  test("keeps pin hydration by default and permits an ordinary-only page", () => {
    expect(sessionListQuery({}).includePinned).toBe(true);
    expect(sessionListQuery({ includePinned: "true" }).includePinned).toBe(true);
    expect(sessionListQuery({ includePinned: "false" }).includePinned).toBe(false);
  });
});
