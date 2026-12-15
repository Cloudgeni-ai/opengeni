import { describe, expect, test } from "bun:test";
import { readableApprovalToolName, sessionInputWaitReason } from "../src/index";

describe("what an open approval or question asks of the person", () => {
  test("an approval says its card title and where it runs", () => {
    expect(
      sessionInputWaitReason({
        kind: "approval",
        title: "Attach acme/api to this chat",
        toolName: "github_repository_attach",
        connector: "GitHub",
        accountLabel: "markus",
        serverName: null,
        count: 1,
      }),
    ).toBe("Attach acme/api to this chat (GitHub · markus)");
  });

  test("an approval without a title says its tool as words, its server and how many more wait", () => {
    expect(
      sessionInputWaitReason({
        kind: "approval",
        title: "  ",
        toolName: "mcp_gmail__batch_modify_messages",
        connector: null,
        accountLabel: null,
        serverName: "Gmail",
        count: 3,
      }),
    ).toBe("Modify messages (Gmail) (+2 more)");
  });

  test("a question says its first prompt; a long one is cut to the waiting-on limit", () => {
    expect(sessionInputWaitReason({ kind: "question", prompt: "Which\n region?", count: 1 })).toBe(
      "Which region?",
    );
    const long = sessionInputWaitReason({ kind: "question", prompt: "x".repeat(400), count: 1 })!;
    expect(long.length).toBe(280);
    expect(long.endsWith("…")).toBe(true);
    expect(sessionInputWaitReason({ kind: "question", prompt: " ", count: 1 })).toBeNull();
    expect(sessionInputWaitReason(null)).toBeNull();
  });

  test("tool names read as the inbox titles them", () => {
    expect(readableApprovalToolName("sendSlackMessage")).toBe("Send slack message");
    expect(readableApprovalToolName("tool")).toBe("A tool call");
    expect(readableApprovalToolName("a".repeat(64))).toBe("A tool call");
    expect(readableApprovalToolName(null)).toBe("A tool call");
  });
});
