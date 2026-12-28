import { describe, expect, test } from "bun:test";
import {
  ActivateAgentSetupRequest,
  AGENT_SETUP_PLAN_MAX_LENGTH,
  AgentSetup,
  AgentSetupChoice,
  FIRST_PARTY_MCP_TOOL_NAMES,
  IncidentTelemetryPreflight,
  ReadyMadeSetup,
  UpdateAgentSetupRequest,
  agentSetupRecordOf,
  agentSetupRemovesAccess,
  isUnselectableFirstPartyMcpTool,
} from "../src/index";

// A guided setup's record on its chat, as the draft client wrote it and as
// the server keeps it.

describe("agent setup records", () => {
  test("a chat's first record (the client's shape) reads, with defaults", () => {
    const record = agentSetupRecordOf({
      agentSetup: {
        v: 1,
        templateKey: "triage",
        choice: {
          when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone: "UTC" } },
          tools: ["Linear.app", "linear.app", "github.com"],
          updates: "#triage",
        },
      },
    });
    expect(record).toEqual({
      templateKey: "triage",
      describe: null,
      plan: null,
      revision: 0,
      activatedRevision: null,
      agentAdded: false,
      triggerAdded: false,
      triggerAttempt: 0,
      accessRemovedAt: null,
      choice: {
        when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone: "UTC" } },
        tools: ["linear.app", "github.com"],
        updates: { channel: "#triage" },
        repositories: [],
        scope: null,
        approvals: [],
        posts: null,
      },
    });
  });

  test("anything else is not a setup", () => {
    const choice = { when: { kind: "manual" }, tools: [] };
    for (const metadata of [
      null,
      {},
      { agentSetup: "triage" },
      { agentSetup: { v: 2, templateKey: "triage", choice } },
      { agentSetup: { v: 1, choice } },
      { agentSetup: { v: 1, templateKey: "triage", choice: "manual" } },
    ]) {
      expect(agentSetupRecordOf(metadata as Record<string, unknown> | null)).toBeNull();
    }
    expect(
      agentSetupRecordOf({ agentSetup: { v: 1, describe: "Watch", choice, revision: 3 } })
        ?.revision,
    ).toBe(3);
    // When access was taken away: a whole count of milliseconds, else none.
    const removedAt = (accessRemovedAt: unknown) =>
      agentSetupRecordOf({ agentSetup: { v: 1, templateKey: "triage", choice, accessRemovedAt } })
        ?.accessRemovedAt;
    expect(removedAt(1_765_000_000_000)).toBe(1_765_000_000_000);
    expect(removedAt("1765000000000")).toBeNull();
    expect(removedAt(1.5)).toBe(0);
  });

  test("a choice past a limit reads leniently: what can't be read is left out", () => {
    const record = agentSetupRecordOf({
      agentSetup: {
        v: 1,
        templateKey: "triage",
        activatedRevision: 2,
        agentAdded: true,
        triggerAttempt: 1,
        revision: 2,
        choice: {
          when: { kind: "schedule", cadence: { blob: "x".repeat(5_000) } },
          tools: [...Array.from({ length: 25 }, (_, index) => `tool${index}.com`), 7],
          updates: { channel: `#${"c".repeat(100)}`, slackBotChannelId: "nope" },
          approvals: [
            { connector: "github.com", tool: "merge_pull_request", permission: "block" },
            { connector: "github.com" },
          ],
          scope: "s".repeat(600),
        },
      },
    });
    expect(record).not.toBeNull();
    expect(record!.choice.when).toEqual({ kind: "manual" });
    expect(record!.choice.tools).toHaveLength(20);
    expect(record!.choice.updates?.channel).toHaveLength(81);
    expect(record!.choice.approvals).toEqual([
      { connector: "github.com", tool: "merge_pull_request", permission: "block" },
    ]);
    expect(record!.choice.scope).toHaveLength(500);
    expect(record).toMatchObject({
      activatedRevision: 2,
      agentAdded: true,
      triggerAdded: false,
      triggerAttempt: 1,
    });
  });

  test("what it posts is kept through a strict and a lenient read; anything else is null", () => {
    const read = (choice: Record<string, unknown>) =>
      agentSetupRecordOf({ agentSetup: { v: 1, templateKey: "pr-reviewer", choice } })?.choice
        .posts;
    for (const posts of ["critical", "bugs", "all"] as const) {
      expect(read({ when: { kind: "manual" }, tools: [], posts })).toBe(posts);
      // Read leniently (a tool list past its limit), it is still kept.
      expect(
        read({
          when: { kind: "manual" },
          tools: Array.from({ length: 25 }, (_, i) => `t${i}.com`),
          posts,
        }),
      ).toBe(posts);
      expect(
        UpdateAgentSetupRequest.parse({
          expectedRevision: 0,
          choice: { when: { kind: "manual" }, tools: [], posts },
        }).choice?.posts,
      ).toBe(posts);
    }
    expect(read({ when: { kind: "manual" }, tools: [] })).toBeNull();
    expect(read({ when: { kind: "manual" }, tools: [], posts: "nits" })).toBeNull();
    expect(
      AgentSetupChoice.safeParse({ when: { kind: "manual" }, tools: [], posts: "nits" }).success,
    ).toBe(false);
  });

  test("a ready-made item's posting default is null unless it sets one", () => {
    expect(ReadyMadeSetup.parse({}).posts).toBeNull();
    expect(ReadyMadeSetup.parse({ posts: "bugs" }).posts).toBe("bugs");
    expect(ReadyMadeSetup.safeParse({ posts: "everything" }).success).toBe(false);
  });

  test("requests name the revision they were made at", () => {
    const choice = { when: { kind: "manual" }, tools: [], updates: "" };
    expect(
      UpdateAgentSetupRequest.parse({ expectedRevision: 0, choice }).choice?.updates,
    ).toBeNull();
    expect(
      UpdateAgentSetupRequest.parse({ expectedRevision: 0, choice: { ...choice, posts: null } })
        .choice?.posts,
    ).toBeNull();
    expect(
      UpdateAgentSetupRequest.safeParse({ expectedRevision: 0, choice: { ...choice, posts: "x" } })
        .success,
    ).toBe(false);
    expect(UpdateAgentSetupRequest.safeParse({ choice }).success).toBe(false);
  });

  test("a plan is kept trimmed within its limit; a save may carry only the plan", () => {
    const choice = { when: { kind: "manual" }, tools: [] };
    const read = (plan: unknown) =>
      agentSetupRecordOf({ agentSetup: { v: 1, templateKey: "optimizer", choice, plan } })?.plan;
    expect(read("  Check the slowest jobs first.\n")).toBe("Check the slowest jobs first.");
    expect(read(undefined)).toBeNull();
    expect(read("   ")).toBeNull();
    expect(read({ text: "x" })).toBeNull();
    expect(read("p".repeat(AGENT_SETUP_PLAN_MAX_LENGTH + 50))).toHaveLength(
      AGENT_SETUP_PLAN_MAX_LENGTH,
    );
    // One a save would refuse reads as none: not plain text, or a described setup's.
    expect(read("Check\u0000 first.")).toBeNull();
    expect(
      agentSetupRecordOf({ agentSetup: { v: 1, describe: "An agent", choice, plan: "A plan." } })
        ?.plan,
    ).toBeNull();

    const plan = UpdateAgentSetupRequest.parse({ expectedRevision: 2, plan: " A plan. " });
    expect(plan).toEqual({ expectedRevision: 2, plan: "A plan." });
    expect(UpdateAgentSetupRequest.parse({ expectedRevision: 2, plan: null }).plan).toBeNull();
    expect(
      UpdateAgentSetupRequest.safeParse({
        expectedRevision: 2,
        plan: "p".repeat(AGENT_SETUP_PLAN_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(UpdateAgentSetupRequest.safeParse({ expectedRevision: 2, plan: 7 }).success).toBe(false);
    // Plain text: line breaks and tabs, no other control characters.
    expect(UpdateAgentSetupRequest.safeParse({ expectedRevision: 2, plan: "a\n\tb" }).success).toBe(
      true,
    );
    // Nor anything the person can't see in the review but the agent would read.
    const hidden = [
      "\u0000",
      "\u0007",
      "\u001b[2J",
      "\u007f",
      "\u0085",
      "\u200b",
      "\u202e",
      "\u2028",
      "\ufeff",
      "\u{e0041}\u{e006c}",
      "\ud800",
      "\ue000",
      "\ufe00",
      "\u{e0100}\u{e01ef}",
      "\u180b",
      "\ufe0f\ufe0f",
      "\ufe0e\ufe0f",
      "\u200c\u200c",
      "\u200d\u200c",
      "\u00ad",
      "\u{e0080}",
      "\ufff0",
      "\u034f",
      "\u3164\u3164",
      "\u115f",
      "\uffa0",
      "\u17b4",
    ];
    for (const control of hidden) {
      expect(
        UpdateAgentSetupRequest.safeParse({ expectedRevision: 2, plan: `a${control}b` }).success,
      ).toBe(false);
      expect(
        ActivateAgentSetupRequest.safeParse({ expectedRevision: 2, plan: `a${control}b` }).success,
      ).toBe(false);
      expect(read(`a${control}b`)).toBeNull();
    }
    expect(read("Café, naïve — 日本語 ✅ ❤\ufe0f ✔\ufe0e")).toBe(
      "Café, naïve — 日本語 ✅ ❤\ufe0f ✔\ufe0e",
    );
    // A joiner or non-joiner at a time is ordinary text: Persian, joined emoji.
    // A character newer than this server's Unicode data stays.
    for (const text of [
      "می\u200cخواهم",
      "👨\u200d👩\u200d👧",
      "❤\ufe0f\u200d🔥",
      "New \u{1faea}",
    ]) {
      expect(read(text)).toBe(text);
    }
    // Windows and old Mac line breaks become `\n`.
    expect(UpdateAgentSetupRequest.parse({ expectedRevision: 2, plan: "a\r\nb\rc" }).plan).toBe(
      "a\nb\nc",
    );
    expect(ActivateAgentSetupRequest.parse({ expectedRevision: 2, plan: "a\r\nb" }).plan).toBe(
      "a\nb",
    );
    expect(read("a\r\nb")).toBe("a\nb");
    // The refusal names the character, so the chat can fix it.
    expect(
      UpdateAgentSetupRequest.safeParse({ expectedRevision: 2, plan: "Label\u202e first." }).error
        ?.issues[0]?.message,
    ).toBe("A plan is plain text: remove the hidden or control character U+202E.");
    // Turn on names the plan the person saw.
    expect(ActivateAgentSetupRequest.parse({ expectedRevision: 3, plan: " A plan. " }).plan).toBe(
      "A plan.",
    );
    expect(ActivateAgentSetupRequest.parse({ expectedRevision: 3 }).plan).toBeUndefined();
    // A setup from a server that predates plans reads as none.
    const setup = AgentSetup.parse({
      sessionId: "00000000-0000-4000-8000-000000000001",
      templateKey: "optimizer",
      describe: null,
      choice,
      revision: 0,
      active: false,
      agentId: null,
      agentAdded: false,
      triggerAdded: false,
      triggerTaskId: null,
    });
    expect(setup.plan).toBeNull();
  });

  test("no selection holds the setup chat's own tool or those of tasks, and no preflight can name them", () => {
    const unselectable = FIRST_PARTY_MCP_TOOL_NAMES.filter(isUnselectableFirstPartyMcpTool);
    expect(unselectable).toEqual(["task_set", "task_read", "agent_setup_plan_save"]);
    const names = (tool: string) =>
      IncidentTelemetryPreflight.shape.requiredFirstPartyMcpTools.safeParse([tool]).success;
    for (const tool of unselectable) expect(names(tool)).toBe(false);
    expect(names("session_get")).toBe(true);
  });

  test("activation requests are strict", () => {
    expect(ActivateAgentSetupRequest.safeParse({ expectedRevision: 1, extra: 1 }).success).toBe(
      false,
    );
    expect(
      ActivateAgentSetupRequest.parse({ expectedRevision: 1, trigger: null }).trigger,
    ).toBeNull();
  });
});

describe("taking away access", () => {
  test("a change takes away a tool, the updates channel, a repository or a tool's use", () => {
    const repo = (id: number, fullName = `acme/${id}`) => ({
      githubRepositoryId: id,
      githubInstallationId: 1,
      fullName,
    });
    const before = AgentSetupChoice.parse({
      when: { kind: "manual" },
      tools: ["linear.app", "github.com"],
      updates: { channel: "#triage" },
      repositories: [repo(1), repo(2)],
      approvals: [{ connector: "linear.app", tool: "delete_issue", permission: "block" }],
    });
    const removes = (after: Partial<AgentSetupChoice>) =>
      agentSetupRemovesAccess(before, { ...before, ...after });
    expect(removes({})).toBe(false);
    // Adding, reordering or renaming takes nothing away.
    expect(removes({ tools: ["github.com", "linear.app", "notion.so"] })).toBe(false);
    expect(removes({ repositories: [repo(2), repo(1, "acme/renamed"), repo(3)] })).toBe(false);
    expect(
      removes({
        approvals: [
          { connector: "linear.app", tool: "delete_issue", permission: "block" },
          { connector: "linear.app", tool: "close_issue", permission: "ask" },
        ],
      }),
    ).toBe(false);
    expect(removes({ approvals: [] })).toBe(false);
    expect(
      removes({
        approvals: [{ connector: "Linear.app", tool: "delete_issue", permission: "block" }],
      }),
    ).toBe(false);
    // Dropping, or blocking a tool's use, does.
    expect(removes({ tools: ["github.com"] })).toBe(true);
    expect(removes({ updates: { channel: "#other" } })).toBe(true);
    expect(removes({ updates: null })).toBe(true);
    expect(removes({ repositories: [repo(1)] })).toBe(true);
    expect(removes({ repositories: [repo(1), repo(4, "acme/2")] })).toBe(true);
    expect(
      removes({
        approvals: [
          ...before.approvals,
          { connector: "linear.app", tool: "close_issue", permission: "block" },
        ],
      }),
    ).toBe(true);
    // A guardrail loosened, then set back to its own setting (the review
    // drops its approval): it may be Block again.
    const loosened = {
      ...before,
      approvals: [{ connector: "github.com", tool: "merge_pull_request", permission: "ask" }],
    } as AgentSetupChoice;
    expect(agentSetupRemovesAccess(loosened, { ...loosened, approvals: [] })).toBe(true);
    expect(
      agentSetupRemovesAccess(loosened, {
        ...loosened,
        approvals: [{ connector: "github.com", tool: "merge_pull_request", permission: "allow" }],
      }),
    ).toBe(false);
    // Repositories count only while GitHub is chosen.
    const withoutGitHub = { ...before, tools: ["linear.app"], updates: null };
    expect(agentSetupRemovesAccess(withoutGitHub, { ...withoutGitHub, repositories: [] })).toBe(
      false,
    );
  });
});
