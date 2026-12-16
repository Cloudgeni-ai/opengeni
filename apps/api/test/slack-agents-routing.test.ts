// Slack agents are chosen deterministically, before any model runs. These cases
// pin the rules people rely on: how a name is read, when a thread switches
// agent, and that an installation with no agents decides exactly as before.
import { describe, expect, test } from "bun:test";
import {
  matchSlackAgentAddress,
  slackTextNamesAgent,
  withinOneEdit,
  type SlackRoutingAgent,
} from "../src/integrations/slack-agent-address";
import {
  buildSlackAgentSuggestionAskedMessage,
  buildSlackAgentSuggestionMessage,
  renderSlackAgentStartLine,
  SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
  slackAgentHintLine,
  slackAgentSessionInstructions,
  slackNoAccessToAgentText,
  slackUnknownAgentText,
} from "../src/integrations/slack-agents";
import {
  resolveSlackWorkspaceRoute,
  slackAgentAddressForEntry,
  slackAgentAddressMayMoveThread,
  slackRequestTextForAnotherAgent,
  slackRoutedRequestText,
  slackTextAuthoredByInvoker,
  type SlackRouteInputs,
} from "../src/integrations/slack-routing";
import { slackAgentIntroText } from "../src/routes/slack-agents";
import { slackAgentNameKey } from "@opengeni/contracts";

const ACCOUNT = "account-1";
const HOME = { accountId: ACCOUNT, workspaceId: "workspace-home" };
const ACME = { accountId: ACCOUNT, workspaceId: "workspace-acme", label: "Acme", personal: false };
const LABS = { accountId: ACCOUNT, workspaceId: "workspace-labs", label: "Labs", personal: false };
const SECRET = {
  accountId: ACCOUNT,
  workspaceId: "workspace-secret",
  label: "Secret",
  personal: false,
};

function agent(id: string, name: string, workspace: { workspaceId: string; label: string }) {
  return {
    id,
    name,
    nameKey: slackAgentNameKey(name),
    targetAccountId: ACCOUNT,
    targetWorkspaceId: workspace.workspaceId,
    targetWorkspaceLabel: workspace.label,
  } satisfies SlackRoutingAgent;
}

const ANALYTICS = agent("agent-analytics", "Analytics", ACME);
const DATA_TEAM = agent("agent-data-team", "Data Team", LABS);
const DATA = agent("agent-data", "Data", LABS);
const VAULT = agent("agent-vault", "Vault", SECRET);
const AGENTS = [ANALYTICS, DATA_TEAM, DATA, VAULT];

function inputs(overrides: Partial<SlackRouteInputs> = {}): SlackRouteInputs {
  return {
    home: HOME,
    entry: {
      triggerKind: "app_mention",
      slackChannelId: "C-DESIGN",
      slackUserId: "U-SAM",
      text: "<@U0BOT> ship it",
    },
    threadTenancy: null,
    channelRoute: null,
    dmRoute: null,
    personalWorkspaceId: null,
    candidates: [ACME, LABS],
    botUserId: "U0BOT",
    routingEnabled: true,
    askEnabled: true,
    agents: AGENTS,
    ...overrides,
  };
}

function mention(text: string, overrides: Partial<SlackRouteInputs["entry"]> = {}) {
  return {
    triggerKind: "app_mention" as const,
    slackChannelId: "C-DESIGN",
    slackUserId: "U-SAM",
    text: `<@U0BOT> ${text}`,
    ...overrides,
  };
}

describe("reading an agent's name", () => {
  const options = { allowBare: true, allowPlus: true };

  test("ignores case, spaces and hyphens, and prefers the longest name", () => {
    for (const typed of ["Data Team how many?", "data-team how many?", "DATATEAM how many?"]) {
      const found = matchSlackAgentAddress(typed, AGENTS, options);
      expect(found).toMatchObject({ kind: "agent", agent: { id: DATA_TEAM.id } });
      expect(found?.kind === "agent" && found.remainder).toBe("how many?");
    }
    expect(matchSlackAgentAddress("Data how many?", AGENTS, options)).toMatchObject({
      kind: "agent",
      agent: { id: DATA.id },
    });
  });

  test("+name works, and tolerates one typo only when one agent is that close", () => {
    expect(matchSlackAgentAddress("+analytics revenue?", AGENTS, options)).toMatchObject({
      kind: "agent",
      agent: { id: ANALYTICS.id },
      via: "plus",
    });
    expect(matchSlackAgentAddress("+analytcs revenue?", AGENTS, options)).toMatchObject({
      kind: "agent",
      agent: { id: ANALYTICS.id },
    });
    // A bare typo is ordinary text.
    expect(matchSlackAgentAddress("analytcs revenue?", AGENTS, options)).toBeNull();
    expect(matchSlackAgentAddress("+nobody hi", AGENTS, options)).toEqual({
      kind: "unknown",
      requested: "nobody",
    });
  });

  test("a typo close to two agents is not guessed", () => {
    const pair = [agent("a", "Dana", ACME), agent("b", "Dina", LABS)];
    expect(matchSlackAgentAddress("+dena hi", pair, options)).toEqual({
      kind: "unknown",
      requested: "dena",
    });
  });

  test("a name must end at a word boundary", () => {
    expect(matchSlackAgentAddress("Analyticsy is down", AGENTS, options)).toBeNull();
    expect(matchSlackAgentAddress("Analytics, is it down?", AGENTS, options)).toMatchObject({
      kind: "agent",
      remainder: "is it down?",
    });
  });

  test("+1, +100 and a lone + are Slack idioms, not calls", () => {
    for (const typed of ["+1 good idea, do it", "+100", "+ also check X", "+"]) {
      expect(matchSlackAgentAddress(typed, AGENTS, options)).toBeNull();
    }
    // A name starting with a digit still matches when typed exactly.
    const ops = agent("agent-42", "42 Ops", ACME);
    expect(matchSlackAgentAddress("+42-ops restart it", [ops], options)).toMatchObject({
      kind: "agent",
      agent: { id: ops.id },
      remainder: "restart it",
    });
    expect(matchSlackAgentAddress("+42-op restart it", [ops], options)).toBeNull();
  });

  test("a typo match keeps the rest of the request", () => {
    expect(matchSlackAgentAddress("+analytic is down", AGENTS, options)).toMatchObject({
      kind: "agent",
      agent: { id: ANALYTICS.id },
      remainder: "is down",
    });
  });

  test("no agents never matches", () => {
    expect(matchSlackAgentAddress("+analytics hi", [], options)).toBeNull();
  });

  test("one edit", () => {
    expect(withinOneEdit("analytics", "analytcs")).toBe(true);
    expect(withinOneEdit("analytics", "analytixs")).toBe(true);
    expect(withinOneEdit("analytics", "anlytcs")).toBe(false);
  });
});

describe("where a name can be used", () => {
  test("after a mention, a bare name and +name both work", () => {
    expect(slackAgentAddressForEntry(mention("Analytics hi"), AGENTS, "U0BOT")).toMatchObject({
      agent: { id: ANALYTICS.id },
    });
    expect(slackAgentAddressForEntry(mention("+analytics hi"), AGENTS, "U0BOT")).toMatchObject({
      agent: { id: ANALYTICS.id },
    });
  });

  test("without a mention, only +name, and only in a DM", () => {
    const dm = { triggerKind: "dm" as const, slackChannelId: "D123", text: "+analytics hi" };
    expect(slackAgentAddressForEntry(dm, AGENTS, "U0BOT")).toMatchObject({
      agent: { id: ANALYTICS.id },
    });
    expect(slackAgentAddressForEntry({ ...dm, text: "Analytics hi" }, AGENTS, "U0BOT")).toBeNull();
    expect(
      slackAgentAddressForEntry(
        { triggerKind: "thread_reply", slackChannelId: "C-DESIGN", text: "+analytics hi" },
        AGENTS,
        "U0BOT",
      ),
    ).toBeNull();
  });

  test("a bare name counts only right after the mention", () => {
    const prose = {
      triggerKind: "app_mention" as const,
      slackChannelId: "C-DESIGN",
      text: "Analytics said <@U0BOT> please summarize",
    };
    expect(slackAgentAddressForEntry(prose, AGENTS, "U0BOT")).toBeNull();
    expect(
      slackAgentAddressForEntry({ ...prose, text: "+analytics <@U0BOT> hi" }, AGENTS, "U0BOT"),
    ).toMatchObject({ agent: { id: ANALYTICS.id } });
  });

  test("someone else's message never names an agent", () => {
    expect(
      slackAgentAddressForEntry(
        { triggerKind: "message_shortcut", slackChannelId: "C-DESIGN", text: "+analytics hi" },
        AGENTS,
        "U0BOT",
      ),
    ).toBeNull();
  });
});

describe("routing with Slack agents", () => {
  test("an unknown +name in a thread just continues the thread", () => {
    const resolution = resolveSlackWorkspaceRoute(
      inputs({
        entry: mention("+nobody what about this?"),
        threadTenancy: { accountId: ACCOUNT, workspaceId: LABS.workspaceId },
      }),
    );
    expect(resolution).toMatchObject({
      kind: "resolved",
      workspaceId: LABS.workspaceId,
      source: "thread",
    });
  });

  test("a channel's agent counts only while the channel still points at its workspace", () => {
    const route = (targetWorkspaceId: string) => ({
      accountId: ACCOUNT,
      workspaceId: HOME.workspaceId,
      connectionId: "connection-1",
      slackChannelId: "C-DESIGN",
      targetAccountId: ACCOUNT,
      targetWorkspaceId,
      slackAgentId: ANALYTICS.id,
    });
    expect(
      resolveSlackWorkspaceRoute(
        inputs({ channelRoute: route(ACME.workspaceId) as SlackRouteInputs["channelRoute"] }),
      ),
    ).toMatchObject({ source: "channel", slackAgentId: ANALYTICS.id });
    const moved = resolveSlackWorkspaceRoute(
      inputs({ channelRoute: route(LABS.workspaceId) as SlackRouteInputs["channelRoute"] }),
    );
    expect(moved).toMatchObject({ source: "channel", workspaceId: LABS.workspaceId });
    expect(moved).not.toHaveProperty("slackAgentId");
  });

  test("a named agent answers in its own workspace, and the name is stripped", () => {
    const entry = mention("+analytics revenue last week?");
    const resolution = resolveSlackWorkspaceRoute(inputs({ entry }));
    expect(resolution).toMatchObject({
      kind: "resolved",
      workspaceId: ACME.workspaceId,
      source: "agent_name",
      slackAgentId: ANALYTICS.id,
    });
    const address = slackAgentAddressForEntry(entry, AGENTS, "U0BOT");
    expect(slackRoutedRequestText(entry.text, resolution, "U0BOT", address)).toBe(
      "<@U0BOT> revenue last week?",
    );
  });

  test("a name with nothing after it keeps the message as typed", () => {
    const entry = mention("Analytics");
    const resolution = resolveSlackWorkspaceRoute(inputs({ entry }));
    const address = slackAgentAddressForEntry(entry, AGENTS, "U0BOT");
    expect(slackRoutedRequestText(entry.text, resolution, "U0BOT", address)).toBe(entry.text);
  });

  test("an unknown +name is refused with the agents the person can use", () => {
    const resolution = resolveSlackWorkspaceRoute(inputs({ entry: mention("+nobody hi") }));
    expect(resolution).toMatchObject({ kind: "denied", reason: "unknown_agent" });
    if (resolution.kind !== "denied") throw new Error("expected a refusal");
    expect(resolution.usableAgents?.map((usable) => usable.id)).toEqual([
      ANALYTICS.id,
      DATA_TEAM.id,
      DATA.id,
    ]);
  });

  test("an agent in a workspace the person cannot use is refused by name", () => {
    const resolution = resolveSlackWorkspaceRoute(inputs({ entry: mention("+vault hi") }));
    expect(resolution).toMatchObject({
      kind: "denied",
      reason: "no_access_to_agent",
      agent: { id: VAULT.id },
    });
  });

  test("the in X: prefix still wins over a name", () => {
    expect(
      resolveSlackWorkspaceRoute(inputs({ entry: mention("in Labs: Analytics numbers") })),
    ).toMatchObject({ kind: "resolved", workspaceId: LABS.workspaceId, source: "prefix" });
  });

  test("a channel set to an agent sends plain mentions to it", () => {
    const channelRoute = {
      id: "route-1",
      accountId: ACCOUNT,
      workspaceId: HOME.workspaceId,
      connectionId: "connection-1",
      slackTeamId: "T1",
      slackChannelId: "C-DESIGN",
      targetAccountId: ACCOUNT,
      targetWorkspaceId: ACME.workspaceId,
      decidedBySubjectId: "user:sam",
      decidedBySlackUserId: "admin",
      source: "admin" as const,
      slackAgentId: ANALYTICS.id,
      version: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    expect(resolveSlackWorkspaceRoute(inputs({ channelRoute }))).toMatchObject({
      kind: "resolved",
      workspaceId: ACME.workspaceId,
      source: "channel",
      slackAgentId: ANALYTICS.id,
    });
    // A name still overrides the channel setting.
    expect(
      resolveSlackWorkspaceRoute(inputs({ channelRoute, entry: mention("+data-team hi") })),
    ).toMatchObject({ slackAgentId: DATA_TEAM.id, source: "agent_name" });
  });

  test("a plain mention in a thread continues it; a different name switches it", () => {
    const threadTenancy = { accountId: ACCOUNT, workspaceId: ACME.workspaceId };
    expect(
      resolveSlackWorkspaceRoute(
        inputs({ threadTenancy, threadAgentId: ANALYTICS.id, entry: mention("and now?") }),
      ),
    ).toMatchObject({ kind: "resolved", source: "thread", workspaceId: ACME.workspaceId });
    expect(
      resolveSlackWorkspaceRoute(
        inputs({ threadTenancy, threadAgentId: ANALYTICS.id, entry: mention("+analytics more") }),
      ),
    ).toMatchObject({ kind: "resolved", source: "thread" });
    expect(
      resolveSlackWorkspaceRoute(
        inputs({
          threadTenancy,
          threadAgentId: ANALYTICS.id,
          entry: mention("+data-team take it"),
        }),
      ),
    ).toMatchObject({
      kind: "resolved",
      source: "agent_name",
      slackAgentId: DATA_TEAM.id,
      workspaceId: LABS.workspaceId,
      switchThread: true,
    });
  });

  test("a handed-off request goes to exactly that agent", () => {
    expect(resolveSlackWorkspaceRoute(inputs({ handoffAgentId: DATA_TEAM.id }))).toMatchObject({
      kind: "resolved",
      source: "handoff",
      slackAgentId: DATA_TEAM.id,
    });
  });

  test("the picker offers agents in a channel but not in a DM", () => {
    const channel = resolveSlackWorkspaceRoute(inputs());
    expect(channel).toMatchObject({ kind: "ask" });
    expect(channel.kind === "ask" && channel.agents?.map((usable) => usable.id)).toEqual([
      ANALYTICS.id,
      DATA_TEAM.id,
      DATA.id,
    ]);
    const dm = resolveSlackWorkspaceRoute(
      inputs({
        entry: { triggerKind: "dm", slackChannelId: "D1", slackUserId: "U-SAM", text: "hi" },
      }),
    );
    expect(dm).toEqual({ kind: "ask", candidates: [ACME, LABS] });
  });

  test("with no agents every decision is what it was before", () => {
    const cases: Partial<SlackRouteInputs>[] = [
      {},
      { entry: mention("+analytics hi") },
      { entry: mention("Analytics hi") },
      { candidates: [ACME] },
      { candidates: [] },
      { threadTenancy: { accountId: ACCOUNT, workspaceId: LABS.workspaceId } },
      {
        entry: { triggerKind: "dm", slackChannelId: "D1", slackUserId: "U-SAM", text: "+x" },
      },
      { routingEnabled: false },
    ];
    for (const overrides of cases) {
      const without = { ...inputs(overrides) };
      delete without.agents;
      expect(resolveSlackWorkspaceRoute(inputs({ ...overrides, agents: [] }))).toEqual(
        resolveSlackWorkspaceRoute(without),
      );
    }
  });

  test("with routing off, agents are ignored", () => {
    expect(
      resolveSlackWorkspaceRoute(inputs({ routingEnabled: false, entry: mention("+analytics x") })),
    ).toMatchObject({ kind: "resolved", source: "installation", workspaceId: HOME.workspaceId });
  });
});

describe("what people read", () => {
  test("refusals name the agent and its workspace, never a bot", () => {
    expect(slackNoAccessToAgentText(VAULT, "https://example.test/link")).toBe(
      "Vault works in the Secret workspace, which you don't have access to. Request access: https://example.test/link. No chat was started.",
    );
    expect(slackUnknownAgentText("nobody", [ANALYTICS, DATA_TEAM])).toBe(
      "No agent called nobody. Available: Analytics, Data Team. No chat was started.",
    );
    expect(slackUnknownAgentText("", [])).toBe("No agent. No chat was started.");
  });

  test("the first message says who is on it, who passed it on, and the hint once", () => {
    expect(
      renderSlackAgentStartLine({
        sessionUrl: "https://app.test/s/1",
        agentName: "Data Team",
        handedOffByName: "Analytics",
        hint: slackAgentHintLine(
          { name: "Data Team", description: "answers questions about metrics" },
          "U0BOT",
        ),
      }),
    ).toBe(
      "<https://app.test/s/1|Data Team is on it> · Passed on by *Analytics*\n_Data Team: Answers questions about metrics. Next time, ask directly with <@U0BOT> Data Team._",
    );
    // When the channel's settings chose the agent, it says how to ask Opengeni itself.
    expect(
      slackAgentHintLine({ name: "Data Team", description: "Answers questions." }, "U0BOT", {
        plainOpengeniWorkspace: "Labs",
      }),
    ).toBe(
      "_Data Team: Answers questions. Next time, ask directly with <@U0BOT> Data Team. To ask Opengeni itself here, start with `in Labs:`_",
    );
  });

  test("a suggestion is one server-owned line with an Ask button", () => {
    const message = buildSlackAgentSuggestionMessage({
      agentName: "Data Team",
      suggestionId: "suggestion-1",
    });
    expect(message.text).toBe("Data Team handles questions like this.");
    expect(message.blocks).toEqual([
      {
        type: "section",
        block_id: "opengeni_agent_suggestion",
        text: { type: "mrkdwn", text: "Data Team handles questions like this." },
      },
      {
        type: "actions",
        block_id: "opengeni_agent_suggestion_actions",
        elements: [
          {
            type: "button",
            action_id: SLACK_AGENT_SUGGESTION_ASK_ACTION_ID,
            value: "suggestion-1",
            text: { type: "plain_text", text: "Ask Data Team", emoji: true },
          },
        ],
      },
    ]);
    expect(
      buildSlackAgentSuggestionAskedMessage({ agentName: "Data Team", slackUserId: "U-SAM1" }).text,
    ).toBe("Someone asked Data Team.");
    expect(
      buildSlackAgentSuggestionAskedMessage({ agentName: "Data Team", slackUserId: "U0SAM" }).text,
    ).toBe("<@U0SAM> asked Data Team.");
  });

  test("the intro is posted as the agent", () => {
    expect(
      slackAgentIntroText(
        { name: "Analytics", description: "answers revenue questions" },
        { botUserId: "U0BOT", addedBySlackUserId: "U0ADMIN" },
      ),
    ).toBe(
      "Hi, I'm *Analytics*, an Opengeni agent. Answers revenue questions.\nAsk me in any channel: <@U0BOT> Analytics, then your question.\n_Added by <@U0ADMIN>_",
    );
    // Without the admin's Slack account, no "Added by" line.
    expect(
      slackAgentIntroText(
        { name: "R&D <team>", description: "Answers questions." },
        { botUserId: null, addedBySlackUserId: null },
      ),
    ).toBe(
      "Hi, I'm *R&amp;D &lt;team&gt;*, an Opengeni agent. Answers questions.\nAsk me in any channel: @Opengeni R&amp;D &lt;team&gt;, then your question.",
    );
  });

  test("every chat learns its identity, Memory and the other agents", () => {
    const record = (id: string, name: string, description: string, workspaceId: string) => ({
      id,
      accountId: ACCOUNT,
      workspaceId: HOME.workspaceId,
      connectionId: "connection-1",
      slackTeamId: "T1",
      targetAccountId: ACCOUNT,
      targetWorkspaceId: workspaceId,
      name,
      nameKey: slackAgentNameKey(name),
      description,
      avatar: { kind: "emoji" as const, emoji: "📊" },
      instructions: "",
      knowledgeCollectionId: id === "a" ? "11111111-1111-4111-8111-111111111111" : null,
      memoryEnabled: id === "a",
      open: false,
      createdBySubjectId: "user:admin",
      version: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const analytics = record("a", "Analytics", "Answers revenue questions.", ACME.workspaceId);
    const ops = record("b", "Ops", "Handles incidents.", LABS.workspaceId);
    const loaded = {
      records: [analytics, ops],
      routing: [],
      labels: new Map([
        [ACME.workspaceId, "Acme"],
        [LABS.workspaceId, "Labs"],
      ]),
    };
    const text = slackAgentSessionInstructions({ loaded, agent: analytics, handedOffBy: ops });
    expect(text).toContain("You are Analytics");
    expect(text).toContain("groupId 11111111-1111-4111-8111-111111111111");
    expect(text).toContain("slack_agent_chats");
    expect(text).toContain("- Ops (Labs): Handles incidents.");
    expect(text).toContain('People ask you with "@Opengeni Analytics"');
    expect(text).toContain("Answer yourself by default.");
    expect(text).toContain("make your entire final response exactly NO_REPLY");
    expect(text).toContain("slack_agent_suggest");
    expect(text).toContain("slack_agent_propose");
    expect(text).not.toContain("+ops");
    // The server refuses a hand-back; the chat is only told who passed it on.
    expect(text).toContain("Ops passed this request on to you.");
    expect(text).not.toContain("- Analytics");
    expect(text).toContain("groupIds [11111111-1111-4111-8111-111111111111]");
    // Never told to save with workspace scope (DM content reached workspace Knowledge).
    expect(text).not.toContain('scope "workspace"');
    // A DM reads the Memory and saves no Knowledge at all.
    const dm = slackAgentSessionInstructions({
      loaded,
      agent: analytics,
      handedOffBy: null,
      privateChat: true,
    });
    expect(dm).toContain("groupId 11111111-1111-4111-8111-111111111111");
    expect(dm).toContain("never save anything from it to Knowledge");
    expect(dm).not.toContain("knowledge_save");
    // Memory off: no Memory, no other chats.
    const forgetful = slackAgentSessionInstructions({ loaded, agent: ops, handedOffBy: null });
    expect(forgetful).not.toContain("slack_agent_chats");
    const plain = slackAgentSessionInstructions({
      loaded,
      agent: null,
      handedOffBy: null,
      source: "installation",
    });
    expect(plain).toContain("- Analytics (Acme): Answers revenue questions.");
    expect(plain).not.toContain("You are");
    // Plain Opengeni knows it was asked without an agent's name.
    expect(plain).toContain("The person named no agent.");
    const channel = slackAgentSessionInstructions({
      loaded,
      agent: null,
      handedOffBy: null,
      source: "channel",
    });
    expect(channel).toContain(
      "This channel's settings sent the message to Opengeni; the person named no agent.",
    );
    const named = slackAgentSessionInstructions({
      loaded,
      agent: analytics,
      handedOffBy: null,
      source: "agent_name",
    });
    expect(named).not.toContain("named no agent");
  });

  const rosterOf = (count: number) => {
    const many = Array.from({ length: count }, (_, index) => ({
      id: `agent-${index + 1}`,
      accountId: ACCOUNT,
      workspaceId: HOME.workspaceId,
      connectionId: "connection-1",
      slackTeamId: "T1",
      targetAccountId: ACCOUNT,
      targetWorkspaceId: ACME.workspaceId,
      name: `Agent ${index + 1}`,
      nameKey: slackAgentNameKey(`Agent ${index + 1}`),
      description: `Does job ${index + 1}.`,
      avatar: { kind: "emoji" as const, emoji: "📊" },
      instructions: "",
      knowledgeCollectionId: null,
      open: false,
      createdBySubjectId: "user:admin",
      version: 1,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }));
    return slackAgentSessionInstructions({
      loaded: { records: many, routing: [], labels: new Map([[ACME.workspaceId, "Acme"]]) },
      agent: null,
      handedOffBy: null,
    });
  };

  test("a long roster describes the first 20 agents and names up to 30 more", () => {
    const text = rosterOf(60);
    // The rule comes before the list.
    expect(text.indexOf("slack_agent_handoff")).toBeLessThan(text.indexOf("- Agent 1 "));
    expect(text).toContain("- Agent 20 (Acme): Does job 20.");
    expect(text).not.toContain("Does job 21.");
    expect(text).toContain("Also: Agent 21, Agent 22,");
    expect(text).toContain("Agent 50, and 10 more.");
    expect(text).not.toContain("Agent 51");
  });

  test("roster edges: 20, 21 and 50 agents", () => {
    const twenty = rosterOf(20);
    expect(twenty).toContain("- Agent 20 (Acme): Does job 20.");
    expect(twenty).not.toContain("Also:");

    const twentyOne = rosterOf(21);
    expect(twentyOne).not.toContain("Does job 21.");
    expect(twentyOne).toContain("Also: Agent 21.");

    const fifty = rosterOf(50);
    expect(fifty).toContain("Agent 49, Agent 50.");
    expect(fifty).not.toContain("more.");
  });
});

describe("bare names are safe", () => {
  const threadTenancy = { accountId: ACCOUNT, workspaceId: ACME.workspaceId };
  const inThread = (text: string) =>
    resolveSlackWorkspaceRoute(
      inputs({ threadTenancy, threadAgentId: ANALYTICS.id, entry: mention(text) }),
    );

  test("in a thread, a name that starts a sentence doesn't switch agents", () => {
    expect(inThread("data looks fine now")).toMatchObject({
      kind: "resolved",
      source: "thread",
      workspaceId: ACME.workspaceId,
    });
    expect(inThread("Data is wrong on the dashboard")).toMatchObject({ source: "thread" });
    expect(
      slackAgentAddressMayMoveThread(
        slackAgentAddressForEntry(mention("data looks fine now"), AGENTS, "U0BOT"),
      ),
    ).toBe(false);
  });

  test("in a thread, the name alone, or followed by a comma or colon, switches", () => {
    for (const text of ["Data, take this", "Data: take this", "Data", "+data take this"]) {
      expect(inThread(text)).toMatchObject({
        kind: "resolved",
        source: "agent_name",
        slackAgentId: DATA.id,
        switchThread: true,
      });
      expect(
        slackAgentAddressMayMoveThread(slackAgentAddressForEntry(mention(text), AGENTS, "U0BOT")),
      ).toBe(true);
    }
  });

  test("a bare name keeps the whole request; +name is stripped", () => {
    const bare = mention("Data is wrong on the dashboard");
    const resolution = resolveSlackWorkspaceRoute(inputs({ entry: bare }));
    expect(resolution).toMatchObject({ kind: "resolved", slackAgentId: DATA.id });
    expect(
      slackRoutedRequestText(
        bare.text,
        resolution,
        "U0BOT",
        slackAgentAddressForEntry(bare, AGENTS, "U0BOT"),
      ),
    ).toBe("<@U0BOT> Data is wrong on the dashboard");
    const plus = mention("+data is it wrong?");
    expect(
      slackRoutedRequestText(
        plus.text,
        resolveSlackWorkspaceRoute(inputs({ entry: plus })),
        "U0BOT",
        slackAgentAddressForEntry(plus, AGENTS, "U0BOT"),
      ),
    ).toBe("<@U0BOT> is it wrong?");
  });

  test("a request passed to another agent loses only a +name address", () => {
    expect(
      slackRequestTextForAnotherAgent(
        mention("Data, Analytics should check revenue"),
        AGENTS,
        "U0BOT",
      ),
    ).toBe("<@U0BOT> Data, Analytics should check revenue");
    expect(
      slackRequestTextForAnotherAgent(mention("+data how did revenue do?"), AGENTS, "U0BOT"),
    ).toBe("<@U0BOT> how did revenue do?");
    expect(slackRequestTextForAnotherAgent(mention("how did revenue do?"), AGENTS, "U0BOT")).toBe(
      "<@U0BOT> how did revenue do?",
    );
  });

  test("the address reports the punctuation after the name", () => {
    const options = { allowBare: true, allowPlus: true };
    expect(matchSlackAgentAddress("Data, take this", AGENTS, options)).toMatchObject({
      end: ",",
    });
    expect(matchSlackAgentAddress("Data looks fine", AGENTS, options)).toMatchObject({
      end: null,
    });
  });
});

describe("a hand-off needs the person to ask for the agent", () => {
  const TEST_AGENT = agent("agent-test", "Test agent", ACME);
  const cases: [string, SlackRoutingAgent, boolean][] = [
    // Greetings, tests and questions about Opengeni name no agent.
    ["hi", DATA_TEAM, false],
    ["hello there!", ANALYTICS, false],
    ["test I am testing the new setup", TEST_AGENT, false],
    ["what agents are there?", DATA_TEAM, false],
    ["how do Opengeni agents work?", ANALYTICS, false],
    // A request that fits an agent but doesn't name it stays with the chat.
    ["how much revenue did we make last week?", ANALYTICS, false],
    // Naming it, by team or with a typo, or with +name.
    ["ask the data team about churn", DATA_TEAM, true],
    ["can the data tem look at this", DATA_TEAM, true],
    ["get analytcs to check revenue", ANALYTICS, true],
    ["+data-team churn?", DATA_TEAM, true],
    // Mentions and links are not words of the message.
    ["<@UANALYTICS> hi", ANALYTICS, false],
    // Short names take no typo, so ordinary words don't count as asking.
    ["what date is it?", agent("agent-data", "Data", ACME), false],
    ["data looks fine now", agent("agent-data", "Data", ACME), true],
    // A generic last word may be left out when the rest is a real name.
    ["ask the analytics folks", agent("agent-at", "Analytics team", ACME), true],
    ["the data looks off", DATA_TEAM, false],
  ];
  for (const [text, target, expected] of cases) {
    test(`${JSON.stringify(text)} ${expected ? "names" : "doesn't name"} ${target.name}`, () => {
      expect(slackTextNamesAgent(text, target)).toBe(expected);
    });
  }
});

describe("whose text a Slack entry carries", () => {
  test("only text the invoking person wrote can attach the repositories it names", () => {
    for (const kind of ["app_mention", "dm", "slash_command", "thread_reply"]) {
      expect(slackTextAuthoredByInvoker(kind)).toBe(true);
    }
    for (const kind of ["reaction", "message_shortcut", "block_action"]) {
      expect(slackTextAuthoredByInvoker(kind)).toBe(false);
    }
  });
});
