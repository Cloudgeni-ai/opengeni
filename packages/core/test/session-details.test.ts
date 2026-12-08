import { describe, expect, test } from "bun:test";
import {
  decodeContextParts,
  encodeContextParts,
  ModelContextUsageSummary,
  SessionDetailsResponse,
} from "@opengeni/contracts";
import {
  scaleContextParts,
  SessionDetailsCache,
  sessionDetailsContext,
  sessionDetailsInstructions,
  sessionDetailsKnowledge,
  sessionSearchesKnowledge,
} from "../src/domain/session-details";

const sum = (parts: { tokens: number }[] | null) =>
  (parts ?? []).reduce((total, part) => total + part.tokens, 0);

describe("session details", () => {
  test("stored parts are a fixed-order array; later versions' extra parts are ignored", () => {
    const encoded = encodeContextParts([
      { id: "conversation", estimatedTokens: 120 },
      { id: "tools", estimatedTokens: 40 },
    ]);
    expect(encoded).toEqual([0, 40, 0, 120, 0, 0, 0]);
    expect(decodeContextParts(encoded).filter((part) => part.estimatedTokens > 0)).toEqual([
      { id: "tools", estimatedTokens: 40 },
      { id: "conversation", estimatedTokens: 120 },
    ]);
    expect(decodeContextParts([1, 2, 3, 4, 5, 6, 7, 99]).map((part) => part.id)).toEqual([
      "instructions",
      "tools",
      "skills",
      "conversation",
      "tool_results",
      "files",
      "other",
    ]);
    expect(
      ModelContextUsageSummary.safeParse({
        v: 1,
        inputTokens: 10,
        windowTokens: null,
        compactAtTokens: null,
        parts: [1, 2, 3, 4, 5, 6, 7, 99],
        later: true,
      }).success,
    ).toBe(true);
  });

  test("parts scale to the provider's count exactly, largest first", () => {
    const parts = scaleContextParts(
      [
        { id: "instructions", estimatedTokens: 1_000 },
        { id: "tools", estimatedTokens: 3_000 },
        { id: "conversation", estimatedTokens: 2_001 },
      ],
      12_347,
    );
    expect(sum(parts)).toBe(12_347);
    expect(parts!.map((part) => part.id)).toEqual(["tools", "conversation", "instructions"]);
    // Proportions are kept.
    expect(parts![0]!.tokens).toBe(Math.round((3_000 * 12_347) / 6_001));
  });

  test("every part scales by the same ratio, so estimation error is shared", () => {
    const parts = scaleContextParts(
      [
        { id: "conversation", estimatedTokens: 1_000 },
        { id: "files", estimatedTokens: 1_000 },
      ],
      2_200,
    );
    expect(parts).toEqual([
      { id: "conversation", tokens: 1_100 },
      { id: "files", tokens: 1_100 },
    ]);
  });

  test("estimates above the provider's count scale down and drop parts that round to zero", () => {
    const parts = scaleContextParts(
      [
        { id: "conversation", estimatedTokens: 10_000 },
        { id: "other", estimatedTokens: 1 },
      ],
      100,
    );
    expect(sum(parts)).toBe(100);
    expect(parts).toEqual([{ id: "conversation", tokens: 100 }]);
  });

  test("nothing to scale is unknown", () => {
    expect(scaleContextParts([], 10)).toBeNull();
    expect(scaleContextParts([{ id: "files", estimatedTokens: 0 }], 10)).toBeNull();
    expect(scaleContextParts([{ id: "tools", estimatedTokens: 5 }], 0)).toBeNull();
  });

  test("context is null without a provider count and keeps unknown fields null", () => {
    expect(sessionDetailsContext(null, null)).toBeNull();
    expect(sessionDetailsContext(0, null)).toBeNull();
    expect(sessionDetailsContext(4_200, null)).toEqual({
      usedTokens: 4_200,
      windowTokens: null,
      compactAtTokens: null,
      parts: null,
      capturedAt: null,
    });
    const summary = {
      v: 1 as const,
      inputTokens: 4_200,
      windowTokens: 400_000,
      compactAtTokens: 360_000,
      parts: [0, 10],
    };
    const context = sessionDetailsContext(4_200, {
      occurredAt: "2026-12-08T10:00:00.000Z",
      summary,
    });
    expect(context).toEqual({
      usedTokens: 4_200,
      windowTokens: 400_000,
      compactAtTokens: 360_000,
      parts: [{ id: "tools", tokens: 4_200 }],
      capturedAt: "2026-12-08T10:00:00.000Z",
    });
    // A breakdown of another request than the one the count is for is never scaled to it.
    expect(
      sessionDetailsContext(5_000, { occurredAt: "2026-12-08T10:00:00.000Z", summary }),
    ).toEqual({
      usedTokens: 5_000,
      windowTokens: 400_000,
      compactAtTokens: 360_000,
      parts: null,
      capturedAt: null,
    });
    expect(
      SessionDetailsResponse.parse({
        sessionId: "00000000-0000-4000-8000-000000000001",
        context,
        connections: null,
        instructions: null,
        knowledge: null,
      }).context,
    ).toEqual(context);
  });

  test("instructions count the applied policy layers and the chat's own", () => {
    expect(sessionDetailsInstructions(null, "x")).toBeNull();
    expect(sessionDetailsInstructions([], null)).toEqual({ active: 0 });
    expect(
      sessionDetailsInstructions(
        [
          { source: "workspace_instruction_policy", items: 2, utf8Bytes: 10, estimatedTokens: 3 },
          { source: "runtime_skill_catalog", items: 9, utf8Bytes: 10, estimatedTokens: 3 },
        ],
        "  be brief ",
      ),
    ).toEqual({ active: 3 });
    expect(
      sessionDetailsInstructions(
        [{ source: "legacy_workspace_instructions", items: 1, utf8Bytes: 1, estimatedTokens: 1 }],
        "   ",
      ),
    ).toEqual({ active: 1 });
  });

  test("knowledge scopes follow the chat's audience", () => {
    expect(sessionDetailsKnowledge(true, "workspace_shared")).toEqual({
      active: 2,
      scopes: ["organization", "workspace"],
    });
    expect(sessionDetailsKnowledge(true, "user_private")).toEqual({
      active: 3,
      scopes: ["organization", "workspace", "personal"],
    });
    expect(sessionDetailsKnowledge(false, "user_private")).toEqual({ active: 0, scopes: [] });
    expect(sessionDetailsKnowledge(true, null)).toBeNull();
  });

  test("knowledge search needs it among the chat's resolved tools, as a new chat gets it", () => {
    const selected = {
      firstPartyMcpTools: ["knowledge_search" as const],
      firstPartyMcpPermissions: null,
    };
    const none = new Map();
    expect(sessionSearchesKnowledge(selected, [{ id: "opengeni" }], none)).toBe(true);
    // The tool policy dropped the opengeni server, or narrowed it without knowledge_search.
    expect(sessionSearchesKnowledge(selected, [], none)).toBe(false);
    expect(
      sessionSearchesKnowledge(selected, [{ id: "opengeni", allowedTools: ["files_read"] }], none),
    ).toBe(false);
    // Not selected, or without the permission.
    expect(
      sessionSearchesKnowledge(
        { firstPartyMcpTools: [], firstPartyMcpPermissions: null },
        [{ id: "opengeni" }],
        none,
      ),
    ).toBe(false);
    expect(
      sessionSearchesKnowledge(
        { firstPartyMcpTools: ["knowledge_search"], firstPartyMcpPermissions: ["sessions:read"] },
        [{ id: "opengeni" }],
        none,
      ),
    ).toBe(false);
    // The docs server's knowledge_search.
    const docs = new Map([["docs", { id: "docs", allowedTools: ["knowledge_search"] }]]);
    expect(
      sessionSearchesKnowledge(
        { firstPartyMcpTools: [], firstPartyMcpPermissions: null },
        [{ id: "docs" }],
        docs,
      ),
    ).toBe(true);
    expect(
      sessionSearchesKnowledge(
        { firstPartyMcpTools: [], firstPartyMcpPermissions: null },
        [{ id: "docs" }],
        new Map([["docs", { id: "docs", allowedTools: ["docs_read"] }]]),
      ),
    ).toBe(false);
  });

  test("the cache keys by reader and input tokens, expires and stays bounded", () => {
    let now = 0;
    const cache = new SessionDetailsCache(1_000, 2, () => now);
    const value = {
      sessionId: "00000000-0000-4000-8000-000000000001",
      context: null,
      connections: null,
      instructions: null,
      knowledge: null,
    };
    const session = { id: value.sessionId, lastInputTokens: 10, toolPolicyVersion: 1 };
    const alice = cache.key({ workspaceId: "w", subjectId: "user:a", session });
    const bob = cache.key({ workspaceId: "w", subjectId: "user:b", session });
    expect(alice).not.toBe(bob);
    expect(
      cache.key({
        workspaceId: "w",
        subjectId: "user:a",
        session: { ...session, lastInputTokens: 11 },
      }),
    ).not.toBe(alice);
    cache.set(alice, value);
    expect(cache.get(alice)).toBe(value);
    expect(cache.get(bob)).toBeUndefined();
    now = 1_000;
    expect(cache.get(alice)).toBeUndefined();
    // A result with a failed part is kept briefly.
    cache.set(bob, value, 100);
    expect(cache.get(bob)).toBe(value);
    now = 1_100;
    expect(cache.get(bob)).toBeUndefined();
    cache.set("a", value);
    cache.set("b", value);
    cache.set("c", value);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")).toBe(value);
  });
});
