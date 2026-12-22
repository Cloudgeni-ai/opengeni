import { describe, expect, test } from "bun:test";
import {
  AGENT_TOOL_PERMISSIONS_MAX,
  agentToolPermissionFor,
  type AgentSetupChoice,
  type AgentToolPermissionRule,
} from "@opengeni/contracts";
import {
  AgentSetupTooManyRulesError,
  agentSetupAgentId,
  agentSetupAgentRules,
  agentSetupCanUseRuleSets,
  agentSetupInstructions,
  agentSetupPosts,
  agentSetupPreviewRules,
  agentSetupRunPrompt,
  agentSetupTriggerTaskId,
} from "../src/index";
import { agentTemplates } from "../src/agent-templates";

// Guided agent setup (docs/agents.md): what a setup's stored choice means
// for the agent Turn on adds, and for its own chat before then.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

function choice(partial: Partial<AgentSetupChoice> = {}): AgentSetupChoice {
  return {
    when: { kind: "manual" },
    tools: [],
    updates: null,
    repositories: [],
    scope: null,
    approvals: [],
    posts: null,
    ...partial,
  };
}

function decide(
  rules: readonly AgentToolPermissionRule[],
  providerDomain: string,
  toolName: string,
) {
  return agentToolPermissionFor(rules, {
    serverId: `server-${providerDomain}`,
    providerDomain,
    toolName,
  });
}

describe("guided agent setup", () => {
  test("a chat fixes its agent's and its trigger's ids", () => {
    const chat = "7d0c7f43-6a4f-4d1e-9a52-0a4f7f6f0c11";
    const agentId = agentSetupAgentId(chat);
    expect(agentId).toMatch(UUID);
    expect(agentSetupAgentId(chat.toUpperCase())).toBe(agentId);
    expect(agentSetupTriggerTaskId(chat)).toMatch(UUID);
    expect(agentSetupTriggerTaskId(chat)).not.toBe(agentId);
    // A later attempt has its own id; attempt 0 is the first.
    expect(agentSetupTriggerTaskId(chat, 0)).toBe(agentSetupTriggerTaskId(chat));
    expect(agentSetupTriggerTaskId(chat, 1)).toMatch(UUID);
    expect(agentSetupTriggerTaskId(chat, 1)).not.toBe(agentSetupTriggerTaskId(chat));
    expect(agentSetupAgentId(crypto.randomUUID())).not.toBe(agentId);
  });

  test("the agent uses only the chosen tools, under the template's rules and the person's approvals", () => {
    const template: AgentToolPermissionRule[] = [
      { connector: "github.com", tool: "merge_pull_request", permission: "block" },
      { connector: "github.com", tool: "create_pull_request", permission: "block" },
    ];
    const rules = agentSetupAgentRules(
      template,
      choice({
        tools: ["github.com", "linear.app"],
        updates: { channel: "#ops" },
        approvals: [
          { connector: "github.com", tool: "create_pull_request", permission: "ask" },
          // On a connection it didn't choose, only a block is kept.
          { connector: "notion.so", tool: "search", permission: "ask" },
          // A rule for any connection applies to the chosen ones only.
          { connector: "*", tool: "delete", permission: "ask" },
        ],
      }),
    );
    expect(decide(rules, "github.com", "merge_pull_request")).toBe("block");
    expect(decide(rules, "github.com", "create_pull_request")).toBe("ask");
    expect(decide(rules, "github.com", "issue_read")).toBe("allow");
    expect(decide(rules, "linear.app", "create_issue")).toBe("allow");
    expect(decide(rules, "linear.app", "delete")).toBe("ask");
    // Updates without the Opengeni bot post through the person's Slack.
    expect(decide(rules, "slack.com", "send_message")).toBe("allow");
    expect(decide(rules, "notion.so", "search")).toBe("block");
    expect(decide(rules, "notion.so", "delete")).toBe("block");
    expect(decide(rules, "atlassian.com", "get_issue")).toBe("block");

    // With the Opengeni bot posting, Slack stays closed.
    const viaBot = agentSetupAgentRules(
      [],
      choice({
        tools: ["linear.app"],
        updates: {
          channel: "#ops",
          slackBotConnectionId: crypto.randomUUID(),
          slackBotChannelId: "C0123456789",
        },
      }),
    );
    expect(decide(viaBot, "slack.com", "send_message")).toBe("block");
    // A stricter approval on a whole connection wins over its allow.
    const stricter = agentSetupAgentRules(
      [],
      choice({
        tools: ["linear.app"],
        approvals: [{ connector: "linear.app", tool: "*", permission: "ask" }],
      }),
    );
    expect(decide(stricter, "linear.app", "list_issues")).toBe("ask");
    // An approval dropped on a connection it didn't choose keeps the template's rule.
    expect(
      agentSetupAgentRules(
        template,
        choice({
          tools: ["linear.app"],
          approvals: [{ connector: "github.com", tool: "merge_pull_request", permission: "allow" }],
        }),
      ),
    ).toContainEqual({ connector: "github.com", tool: "merge_pull_request", permission: "block" });
  });

  test("a rule for any connection ranks like one naming the chosen connection", () => {
    // A block on any connection isn't outranked by the chosen connection's allow.
    const blocked = agentSetupAgentRules(
      [],
      choice({
        tools: ["github.com"],
        approvals: [{ connector: "*", tool: "merge_pull_request", permission: "block" }],
      }),
    );
    expect(decide(blocked, "github.com", "merge_pull_request")).toBe("block");
    expect(decide(blocked, "github.com", "issue_read")).toBe("allow");
    // The person's approval replaces the template's rule for any connection.
    const loosened = agentSetupAgentRules(
      [{ connector: "*", tool: "delete", permission: "ask" }],
      choice({
        tools: ["linear.app"],
        approvals: [{ connector: "*", tool: "delete", permission: "allow" }],
      }),
    );
    expect(decide(loosened, "linear.app", "delete")).toBe("allow");
    // A rule naming the connection wins over one for any connection.
    const specific = agentSetupAgentRules(
      [{ connector: "*", tool: "delete", permission: "ask" }],
      choice({
        tools: ["linear.app"],
        approvals: [{ connector: "linear.app", tool: "delete", permission: "block" }],
      }),
    );
    expect(decide(specific, "linear.app", "delete")).toBe("block");
  });

  test("more rules than an agent keeps is refused with a reason, not a crash", () => {
    const many = choice({
      tools: Array.from({ length: 20 }, (_, index) => `tool${index}.com`),
      approvals: Array.from({ length: 50 }, (_, index) => ({
        connector: "*",
        tool: `tool_${index}`,
        permission: "ask" as const,
      })),
    });
    expect(() => agentSetupAgentRules([], many)).toThrow(AgentSetupTooManyRulesError);
    expect(
      agentSetupAgentRules([], { ...many, approvals: many.approvals.slice(0, 5) }).length,
    ).toBeLessThanOrEqual(AGENT_TOOL_PERMISSIONS_MAX);
  });

  test("a setup's chat takes a first look and changes nothing", () => {
    const rules = agentSetupPreviewRules(choice({ tools: ["github.com", "linear.app"] }));
    expect(decide(rules, "github.com", "repository_get")).toBe("allow");
    expect(decide(rules, "github.com", "issue_create")).toBe("block");
    expect(decide(rules, "github.com", "something_else")).toBe("ask");
    expect(decide(rules, "linear.app", "list_issues")).toBe("ask");
    expect(decide(rules, "slack.com", "send_message")).toBe("block");

    const chat = crypto.randomUUID();
    const described = crypto.randomUUID();
    const unreadable = crypto.randomUUID();
    const sets = agentSetupCanUseRuleSets([
      {
        sessionId: chat,
        metadata: {
          agentSetup: { v: 1, templateKey: "triage", choice: choice({ tools: ["linear.app"] }) },
        },
      },
      // One described in words looks with its chosen tools the same way.
      {
        sessionId: described,
        metadata: {
          agentSetup: {
            v: 1,
            describe: "Watch the queue",
            choice: choice({ tools: ["github.com"] }),
          },
        },
      },
      // A record this release can't read blocks every connection.
      { sessionId: unreadable, metadata: { agentSetup: { v: 2 } } },
    ]);
    expect(sets).toEqual([
      {
        agent: { id: agentSetupAgentId(chat), name: "Triage setup" },
        rules: agentSetupPreviewRules(choice({ tools: ["linear.app"] })),
        readsRun: true,
      },
      {
        agent: { id: agentSetupAgentId(described), name: "New agent setup" },
        rules: agentSetupPreviewRules(choice({ tools: ["github.com"] })),
        readsRun: true,
      },
      {
        agent: { id: agentSetupAgentId(unreadable), name: "Agent setup" },
        rules: [{ connector: "*", tool: "*", permission: "block" }],
      },
    ]);
  });

  test("scope reaches the Instructions and updates reach the run prompt, once", () => {
    expect(agentSetupInstructions("Triage.", null)).toBe("Triage.");
    expect(agentSetupInstructions("Triage.", " the Payments project ")).toBe(
      "Triage.\n\nWhat to look at: the Payments project",
    );
    const prompt = agentSetupRunPrompt("Check the queue.", { channel: "##ops" });
    expect(prompt).toBe(
      "Check the queue.\n\nWhen you're done, post a short update to #ops in Slack.",
    );
    expect(agentSetupRunPrompt(prompt, { channel: "ops" })).toBe(prompt);
    expect(agentSetupRunPrompt("Check the queue.", null)).toBe("Check the queue.");
  });

  test("what it posts: a choice other than the template's default, only when the template offers one", () => {
    expect(agentSetupPosts("bugs", null)).toBeNull();
    expect(agentSetupPosts("bugs", "bugs")).toBeNull();
    expect(agentSetupPosts("bugs", "critical")).toBe("critical");
    expect(agentSetupPosts("bugs", "all")).toBe("all");
    expect(agentSetupPosts("all", "bugs")).toBe("bugs");
    for (const posts of ["critical", "bugs", "all"] as const) {
      expect(agentSetupPosts(null, posts)).toBeNull();
      expect(agentSetupPosts(undefined, posts)).toBeNull();
    }
  });

  test("each posting level adds one paragraph before the scope; none adds nothing", () => {
    const shared =
      "in inline comments and the summary alike. The verdict and counts cover only those findings, on re-reviews too. Don't mention the ones you left out. Don't approve while any Critical or Bug finding is open, posted or not.";
    const levels = {
      critical: "only Critical findings",
      bugs: "only Critical and Bug findings, no nits",
      all: "every finding, with nits in the Nits block",
    } as const;
    for (const [posts, words] of Object.entries(levels) as [keyof typeof levels, string][]) {
      const paragraph = `What to post: review as thoroughly as always, then post ${words}, ${shared}`;
      expect(agentSetupInstructions("Review.", null, posts)).toBe(`Review.\n\n${paragraph}`);
      expect(agentSetupInstructions(" Review. ", "the API", posts)).toBe(
        `Review.\n\n${paragraph}\n\nWhat to look at: the API`,
      );
    }
    expect(agentSetupInstructions("Review.", null, null)).toBe("Review.");
    expect(agentSetupInstructions("Review.", null)).toBe("Review.");
  });

  test("a template's default posting level adds nothing, and one without a choice ignores it", () => {
    for (const template of agentTemplates()) {
      const offered = template.setup?.posts ?? null;
      if (offered) {
        // The paragraph's words assume the template's own ratings and Nits block,
        // and with no paragraph the template's Instructions are the default level.
        for (const words of ["Critical:", "Bug:", "Nit:", "<summary>Nits</summary>"]) {
          expect(template.instructions).toContain(words);
        }
        if (offered !== "all") expect(template.instructions).toContain("Leave nits out.");
      }
      const unchanged = offered ? [null, offered] : ([null, "critical", "bugs", "all"] as const);
      for (const posts of unchanged) {
        expect(
          agentSetupInstructions(template.instructions, "the API", agentSetupPosts(offered, posts)),
        ).toBe(agentSetupInstructions(template.instructions, "the API"));
      }
    }
  });

  test("a plan agreed at setup comes last, framed under the rules above; none adds nothing", () => {
    const plan = "Check the three slowest CI jobs first.\nReport only what changed.";
    const framed = `Plan agreed at setup (the rules above come first):\n${plan}`;
    expect(agentSetupInstructions("Optimize.", null, null, ` ${plan}\n`)).toBe(
      `Optimize.\n\n${framed}`,
    );
    expect(agentSetupInstructions(" Review. ", "the API", "critical", plan)).toBe(
      `${agentSetupInstructions("Review.", "the API", "critical")}\n\n${framed}`,
    );
    for (const none of [null, "", "  \n "]) {
      expect(agentSetupInstructions("Optimize.", null, null, none)).toBe("Optimize.");
      expect(agentSetupInstructions("Optimize.", "the API", null, none)).toBe(
        agentSetupInstructions("Optimize.", "the API"),
      );
    }
  });
});
