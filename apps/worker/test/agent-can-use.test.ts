import { describe, expect, test } from "bun:test";
import { agentSetupAgentId, agentSetupCanUseRuleSets } from "@opengeni/core";
import {
  agentCanUseDecision,
  agentCanUseFor,
  withAgentCanUse,
} from "../src/activities/agent-turn/agent-can-use";

const call = {
  serverId: "route-gmail-1",
  toolName: "send_email",
  connectionId: "connection-1",
} as Parameters<typeof withAgentCanUse>[1];

describe("agent Can use", () => {
  test("no rules means no floor", () => {
    expect(agentCanUseFor({ ruleSets: [[]], bindings: [], servers: [] })).toBeNull();
    expect(withAgentCanUse(null, call)).toBe(call);
  });

  test("a gateway route resolves to its provider domain", () => {
    const canUse = agentCanUseFor({
      ruleSets: [[{ connector: "gmail.com", tool: "send_email", permission: "ask" }]],
      bindings: [
        {
          serverId: "route-gmail-1",
          canonicalServerId: "gmail",
          providerDomain: "gmail.com",
        },
      ],
      servers: [],
    })!;
    expect(agentCanUseDecision(canUse, call)).toBe("ask");
    expect(withAgentCanUse(canUse, call).minimumDecision).toBe("ask");
  });

  test("a configured server's domain comes from its connection", () => {
    const canUse = agentCanUseFor({
      ruleSets: [[{ connector: "linear.app", tool: "*", permission: "block" }]],
      bindings: null,
      servers: [{ id: "linear", connectionRef: { providerDomain: "linear.app" } }],
    })!;
    expect(
      agentCanUseDecision(canUse, {
        serverId: "linear",
        toolName: "create_issue",
      }),
    ).toBe("block");
  });

  test("Allow follows the connection and Block is never weakened", () => {
    const allow = agentCanUseFor({
      ruleSets: [[{ connector: "*", tool: "*", permission: "allow" }]],
      bindings: [],
      servers: [],
    })!;
    expect(withAgentCanUse(allow, call)).toBe(call);
    const ask = agentCanUseFor({
      ruleSets: [[{ connector: "*", tool: "*", permission: "ask" }]],
      bindings: [],
      servers: [],
    })!;
    expect(withAgentCanUse(ask, { ...call, minimumDecision: "block" }).minimumDecision).toBe(
      "block",
    );
  });

  test("a call without a connection gets one to record the decision on", () => {
    const canUse = agentCanUseFor({
      ruleSets: [[{ connector: "*", tool: "*", permission: "block" }]],
      bindings: [],
      servers: [],
    })!;
    const result = withAgentCanUse(canUse, {
      ...call,
      connectionId: undefined,
    });
    expect(result.connectionId).toBe("agent-can-use:route-gmail-1");
    expect(result.minimumDecision).toBe("block");
  });

  test("a github.com rule covers Opengeni's own GitHub tools", () => {
    const canUse = agentCanUseFor({
      ruleSets: [[{ connector: "github.com", tool: "pull_request_merge", permission: "block" }]],
      bindings: [],
      servers: [],
    })!;
    for (const serverId of ["github_app", "github_personal"]) {
      expect(agentCanUseDecision(canUse, { serverId, toolName: "pull_request_merge" })).toBe(
        "block",
      );
    }
  });

  test("delegating never drops the caller's restrictions: the strictest agent wins", () => {
    const canUse = agentCanUseFor({
      ruleSets: [
        // The delegated agent allows sending and asks for nothing else.
        [{ connector: "slack.com", tool: "send_message", permission: "allow" }],
        // The calling agent blocks all of Slack.
        [{ connector: "slack.com", tool: "*", permission: "block" }],
      ],
      bindings: [
        { serverId: "route-slack", canonicalServerId: "slack", providerDomain: "slack.com" },
      ],
      servers: [],
    })!;
    expect(agentCanUseDecision(canUse, { serverId: "route-slack", toolName: "send_message" })).toBe(
      "block",
    );
  });

  test("the strictest agent and its rule are named on the call", () => {
    const canUse = agentCanUseFor({
      ruleSets: [
        {
          agent: { id: "agent-1", name: "Writer" },
          rules: [{ connector: "*", tool: "*", permission: "ask" }],
        },
        {
          agent: { id: "agent-2", name: "Reviewer" },
          rules: [{ connector: "route-gmail-1", tool: "send_email", permission: "block" }],
        },
      ],
      bindings: [],
      servers: [],
    })!;
    const result = withAgentCanUse(canUse, call);
    expect(result.minimumDecision).toBe("block");
    expect(result.minimumDecisionBy).toEqual({
      agentId: "agent-2",
      agentName: "Reviewer",
      connector: "route-gmail-1",
      tool: "send_email",
      permission: "block",
    });
    // An existing stricter floor keeps its own reason.
    const asks = agentCanUseFor({
      ruleSets: [
        {
          agent: { id: "agent-1", name: "Writer" },
          rules: [{ connector: "*", tool: "*", permission: "ask" }],
        },
      ],
      bindings: [],
      servers: [],
    })!;
    const floored = withAgentCanUse(asks, { ...call, minimumDecision: "block" });
    expect(floored.minimumDecision).toBe("block");
    expect(floored.minimumDecisionBy).toBeUndefined();
  });

  test("a ready-made agent's setup chat: unchosen tools blocked, chosen ones ask, GitHub reads run", () => {
    const chat = crypto.randomUUID();
    const canUse = agentCanUseFor({
      ruleSets: agentSetupCanUseRuleSets([
        {
          sessionId: chat,
          metadata: {
            agentSetup: {
              v: 1,
              templateKey: "triage",
              choice: { when: { kind: "manual" }, tools: ["linear.app", "github.com"] },
            },
          },
        },
      ]),
      bindings: [
        { serverId: "route-gmail-1", canonicalServerId: "gmail", providerDomain: "gmail.com" },
      ],
      servers: [{ id: "linear", connectionRef: { providerDomain: "linear.app" } }],
    })!;
    const gmail = withAgentCanUse(canUse, call);
    expect(gmail.minimumDecision).toBe("block");
    expect(gmail.minimumDecisionBy).toMatchObject({
      agentId: agentSetupAgentId(chat),
      agentName: "Triage setup",
    });
    expect(agentCanUseDecision(canUse, { serverId: "linear", toolName: "create_issue" })).toBe(
      "ask",
    );
    expect(agentCanUseDecision(canUse, { serverId: "github_personal", toolName: "file_get" })).toBe(
      "allow",
    );
    expect(
      agentCanUseDecision(canUse, { serverId: "github_app", toolName: "pull_request_merge" }),
    ).toBe("block");
    // A read Opengeni's own connector lists as only reading runs; nothing
    // else is loosened: other chosen tools ask, unchosen ones stay blocked.
    expect(
      agentCanUseDecision(canUse, { serverId: "linear", toolName: "list_issues", onlyReads: true }),
    ).toBeNull();
    expect(agentCanUseDecision(canUse, { serverId: "linear", toolName: "list_issues" })).toBe(
      "ask",
    );
    expect(withAgentCanUse(canUse, { ...call, onlyReads: true }).minimumDecision).toBe("block");
  });

  test("an agent's own Ask first still asks for a read", () => {
    const canUse = agentCanUseFor({
      ruleSets: [
        {
          agent: { id: "agent-1", name: "Writer" },
          rules: [{ connector: "linear.app", tool: "*", permission: "ask" }],
        },
      ],
      bindings: [],
      servers: [{ id: "linear", connectionRef: { providerDomain: "linear.app" } }],
    })!;
    expect(
      agentCanUseDecision(canUse, { serverId: "linear", toolName: "list_issues", onlyReads: true }),
    ).toBe("ask");
  });
});
