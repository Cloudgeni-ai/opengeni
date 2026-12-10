import { describe, expect, test } from "bun:test";

import {
  connectionsDetail,
  contextBreakdown,
  contextCompactPercent,
  contextIsPartial,
  contextPercentUsed,
  creditUsageDetail,
  fallbackUsageDetail,
  formatTokens,
  instructionsDetail,
  knowledgeDetail,
  repositoryName,
  subscriptionUsageDetail,
} from "../src/app/components/session/chat-details-panel";

describe("chat Details usage row", () => {
  test("a subscription chat shows that subscription's usage left", () => {
    expect(subscriptionUsageDetail("Codex", 62)).toBe("Codex · 62% left");
    // Until the account reports its windows: the subscription, never a spinner.
    expect(subscriptionUsageDetail("Codex", null)).toBe("Codex subscription");
  });

  test("otherwise the organization's credit, or no limit", () => {
    expect(
      creditUsageDetail({ billingEnabled: true, balanceMicros: 8_910_000, currency: "usd" }, false),
    ).toBe("$8.91 credit");
    expect(
      creditUsageDetail({ billingEnabled: false, balanceMicros: 0, currency: "usd" }, true),
    ).toBe("No limit");
    expect(creditUsageDetail(null, false)).toBeNull();
  });

  test("billing off with no allowance reads as no limit", () => {
    expect(
      creditUsageDetail({ billingEnabled: false, balanceMicros: 0, currency: "usd" }, false),
    ).toBe("No limit");
  });

  test("the settled Usage row always has a value", () => {
    // Nothing readable (no allowance, no billing access): said plainly, never left out.
    expect(fallbackUsageDetail(null, false)).toBe("Not available");
    expect(fallbackUsageDetail(null, true)).toBe("No limit");
    expect(
      fallbackUsageDetail({ billingEnabled: true, balanceMicros: 0, currency: "usd" }, false),
    ).toBe("$0 credit");
  });

  test("a repository shows as owner/repo", () => {
    expect(repositoryName("https://github.com/octocat/Hello-World.git")).toBe(
      "octocat/Hello-World",
    );
    expect(repositoryName("git@github.com:octocat/Hello-World.git")).toBe("octocat/Hello-World");
  });
});

describe("chat Details summary rows", () => {
  test("context: % of a known window, none without one", () => {
    expect(contextPercentUsed({ usedTokens: 84_000, windowTokens: 200_000 })).toBe(42);
    expect(contextPercentUsed({ usedTokens: 84_000, windowTokens: null })).toBeNull();
    expect(contextPercentUsed({ usedTokens: 250_000, windowTokens: 200_000 })).toBe(100);
    expect(formatTokens(84_000)).toBe("84k");
    expect(formatTokens(1_050_000)).toBe("1.1m");
  });

  test("context parts keep the server's order as shares, and none when not broken down", () => {
    expect(
      contextBreakdown({
        usedTokens: 100,
        parts: [
          { id: "conversation", tokens: 60 },
          { id: "tool_results", tokens: 40 },
        ],
      }),
    ).toEqual([
      { id: "conversation", label: "Conversation", share: 0.6 },
      { id: "tool_results", label: "Tool results", share: 0.4 },
    ]);
    expect(contextBreakdown({ usedTokens: 100, parts: null })).toEqual([]);
  });

  test("connections say how many need signing in again", () => {
    expect(connectionsDetail(3, 0)).toEqual({ detail: "3", attention: false });
    expect(connectionsDetail(3, 1)).toEqual({ detail: "1 to reconnect", attention: true });
  });

  test("knowledge names the scopes the chat can search", () => {
    expect(knowledgeDetail(["workspace", "personal"])).toBe("Workspace, Personal");
    expect(knowledgeDetail([])).toBe("Off");
  });

  test("the compaction point shows only inside the window", () => {
    expect(contextCompactPercent({ windowTokens: 200_000, compactAtTokens: 160_000 })).toBe(80);
    expect(contextCompactPercent({ windowTokens: 200_000, compactAtTokens: 240_000 })).toBeNull();
    expect(contextCompactPercent({ windowTokens: 200_000, compactAtTokens: 200_000 })).toBeNull();
    expect(contextCompactPercent({ windowTokens: null, compactAtTokens: 160_000 })).toBeNull();
  });

  test("instructions count every layer, and the chat's own read Custom before a request uses them", () => {
    expect(instructionsDetail(true, 0)).toBe("Custom");
    expect(instructionsDetail(true, null)).toBe("Custom");
    expect(instructionsDetail(true, 1)).toBe("1 active");
    expect(instructionsDetail(false, 2)).toBe("2 active");
    expect(instructionsDetail(false, 0)).toBeNull();
  });

  test("a context read with tokens but no summary yet is partial, and is read again", () => {
    const details = (context: unknown) =>
      ({
        sessionId: "s",
        context,
        connections: null,
        instructions: null,
        knowledge: null,
      }) as Parameters<typeof contextIsPartial>[0];
    const partial = {
      usedTokens: 84_000,
      windowTokens: null,
      compactAtTokens: null,
      parts: null,
      capturedAt: null,
    };
    expect(contextIsPartial(details(partial))).toBe(true);
    expect(contextIsPartial(details({ ...partial, windowTokens: 200_000 }))).toBe(false);
    expect(contextIsPartial(details({ ...partial, usedTokens: 0 }))).toBe(false);
    expect(contextIsPartial(details(null))).toBe(false);
    expect(contextIsPartial(null)).toBe(false);
  });
});
