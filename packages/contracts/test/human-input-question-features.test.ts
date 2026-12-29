import { describe, expect, test } from "bun:test";
import {
  AGENT_FUNCTION_TOOL_CAPABILITIES,
  FIRST_PARTY_MCP_TOOL_CAPABILITIES,
  HumanInputQuestion,
  allAgentCapabilities,
  noneAgentCapabilities,
  resolveAgentToolFamilies,
  type ResolvedAgentCapabilities,
  type ResolvedAgentConfig,
} from "../src/index";

const choice = {
  id: "send",
  kind: "single_select" as const,
  prompt: "Send the summary to Sam now?",
  options: [
    { id: "send", label: "Send it", recommended: true, preview: "Hi Sam, ..." },
    { id: "draft", label: "Keep it as a draft" },
  ],
};

describe("request_human_input parameters follow the enabled features", () => {
  test("a confirmation is a single choice with exactly two options", () => {
    const later = { id: "later", label: "Ask me later" };
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ ...choice }, true],
      [{ ...choice, confirm: true }, true],
      [{ ...choice, kind: "multi_select", confirm: true }, false],
      [{ ...choice, confirm: true, options: [...choice.options, later] }, false],
      [
        { ...choice, kind: "multi_select", validation: { minSelections: 1, maxSelections: 2 } },
        true,
      ],
      [{ id: "why", kind: "text", prompt: "Why?", allowOther: false }, true],
    ];
    for (const [candidate, valid] of cases) {
      expect(HumanInputQuestion.safeParse(candidate).success).toBe(valid);
    }
  });
});

function configured(capabilities: ResolvedAgentCapabilities): ResolvedAgentConfig {
  return {
    version: 1,
    from: "none",
    capabilities,
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  };
}

describe("tool families attach what can be used", () => {
  const none = configured(noneAgentCapabilities());

  test("wait_for_input needs something that can resume the agent", () => {
    const detached = { sandboxAttached: false };
    // Human input alone needs no wait: an answer resumes the paused turn and a
    // new message starts one.
    expect(none.capabilities.humanInput).toBe(true);
    expect(resolveAgentToolFamilies(none, detached).waitForInput).toBe(false);
    expect(resolveAgentToolFamilies(none, { sandboxAttached: true }).waitForInput).toBe(true);
    for (const id of [
      "subagents",
      "goals",
      "schedules",
      "browser",
      "media",
      "workspaceAdmin",
    ] as const) {
      const caps = { ...noneAgentCapabilities(), [id]: true };
      expect(resolveAgentToolFamilies(configured(caps), detached).waitForInput).toBe(true);
    }
    // Legacy sessions keep it unconditionally.
    expect(resolveAgentToolFamilies(null, detached).waitForInput).toBe(true);
  });

  test("notifications are off under none and need human input", () => {
    expect(resolveAgentToolFamilies(none).notifications).toBe(false);
    const all = configured(allAgentCapabilities());
    expect(resolveAgentToolFamilies(all).notifications).toBe(true);
    expect(resolveAgentToolFamilies(all, { humanInput: false }).notifications).toBe(false);
    for (const name of [
      "notify_user",
      "notification_withdraw",
      "inbox_tidy",
      "call_user",
    ] as const) {
      expect(FIRST_PARTY_MCP_TOOL_CAPABILITIES[name]).toBe("notifications");
    }
  });

  test("privacy_facts follows its own capability", () => {
    expect(AGENT_FUNCTION_TOOL_CAPABILITIES.privacy_facts).toBe("privacyFacts");
    expect(noneAgentCapabilities().privacyFacts).toBe(false);
    expect(allAgentCapabilities().privacyFacts).toBe(true);
  });
});
