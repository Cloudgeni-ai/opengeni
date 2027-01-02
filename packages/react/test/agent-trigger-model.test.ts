import { expect, test } from "bun:test";

import {
  AGENT_TRIGGER_EVENT_MESSAGE,
  AGENT_TRIGGER_SCHEDULE_MESSAGE,
  AGENT_TRIGGER_NEEDS_SHARING,
  AGENT_TRIGGER_SHARED_DENIED,
  agentTriggerChatWords,
  agentTriggerCreateRequest,
  agentTriggerDraftForPick,
  agentTriggerDraftFromSuggestion,
  agentTriggerIssues,
  agentTriggerMissingSource,
  agentTriggerOptions,
  agentTriggerPickKey,
  agentTriggerAwaitsSecret,
  agentTriggerSecretIssue,
  agentTriggerSourceStep,
  agentTriggerSaveError,
  agentTriggerOnError,
  agentTriggerWithSources,
  agentTriggerRepositoryEvents,
  agentTriggerStartRepositoryEvents,
  addAgentSuggestedTrigger,
  agentTriggerOffers,
  agentUsesGitHub,
  availableCommonTriggers,
  mentionHint,
  suggestionMentionHint,
  AGENT_TRIGGER_OFFERS_MAX,
} from "../src/app/components/agents/agent-trigger-model";
import {
  eventConditionFromDraft,
  newEventTriggerDraft,
} from "../src/components/automations/event-trigger-model";
import {
  eventSourceChoices,
  type EventSourceChoice,
} from "../src/components/automations/event-source-model";
import { createOpenGeniText } from "../src/messages";
import { OpenGeniApiError, type AgentTemplateTrigger, type EventSource } from "@opengeni/sdk";

const t = createOpenGeniText();
const NOW = new Date("2026-11-21T10:00:00.000Z");
const AGENT = { id: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001", name: "Bug fixer" };
const SUGGESTION: AgentTemplateTrigger = {
  name: "When an issue is labelled bug",
  instructions: "An issue was labelled as a bug. Fix it.",
  schedule: null,
  triggers: [
    {
      source: { kind: "github" },
      eventTypes: ["issues.labeled"],
      conditions: [{ field: "data.label", op: "equals", value: "bug" }],
    },
  ] as AgentTemplateTrigger["triggers"],
};
const GITHUB = {
  id: "source-gh",
  name: "Acme GitHub",
  kind: "github",
  status: "active",
  adapter: null,
  mcp: null,
} as unknown as EventSource;

test("a suggestion starts with its events, conditions and message on the person's source", () => {
  const draft = agentTriggerDraftFromSuggestion(SUGGESTION, { sources: [GITHUB] });
  expect(draft.instructions).toBe(SUGGESTION.instructions);
  expect(draft.cadence).toBeNull();
  expect(draft.events.triggers).toEqual([
    expect.objectContaining({ sourceId: "source-gh", eventTypes: ["issues.labeled"] }),
  ]);
  expect(draft.events.triggers[0]!.conditions).toHaveLength(1);
  expect(agentTriggerMissingSource(draft, [GITHUB])).toBeUndefined();
  // Without a GitHub source it asks for one, and takes it once sources load.
  const waiting = agentTriggerDraftFromSuggestion(SUGGESTION, {});
  expect(agentTriggerMissingSource(waiting, [])).toEqual({ kind: "github" });
  const filled = agentTriggerWithSources(waiting.events, [GITHUB]);
  expect(filled.triggers[0]!.sourceId).toBe("source-gh");
  expect(agentTriggerWithSources(filled, [GITHUB])).toBe(filled);
  // GitHub is added here once the workspace has it connected; else connecting comes first.
  expect(agentTriggerSourceStep({ kind: "github" }, { githubConnected: true })).toBe("create");
  expect(agentTriggerSourceStep({ kind: "github" }, { githubConnected: null })).toBe("create");
  expect(agentTriggerSourceStep({ kind: "github" }, { githubConnected: false })).toBe(
    "connect_github",
  );
  expect(
    agentTriggerSourceStep({ kind: "webhook", adapter: "standard" }, { githubConnected: true }),
  ).toBe("add_source");
  // A suggested app webhook is added on the Add a source page too.
  expect(
    agentTriggerSourceStep({ kind: "webhook", adapter: "custom", preset: "linear" } as never, {
      githubConnected: true,
    }),
  ).toBe("add_source");
});

const MENTIONED: AgentTemplateTrigger = {
  name: "Review when mentioned on a PR",
  instructions: "Someone mentioned you on this pull request. Review it.",
  schedule: null,
  oneClick: true,
  triggers: [
    {
      source: { kind: "github" },
      eventTypes: ["issue_comment.created"],
      conditions: [
        { field: "data.issue.pull_request", op: "equals", value: true },
        { field: "data.comment.mentions_app", op: "equals", value: true },
        {
          field: "data.comment.author_association",
          op: "in",
          value: ["OWNER", "MEMBER", "COLLABORATOR"],
        },
      ],
    },
    {
      source: { kind: "github" },
      eventTypes: ["pull_request_review_comment.created"],
      conditions: [{ field: "data.comment.mentions_app", op: "equals", value: true }],
    },
  ] as AgentTemplateTrigger["triggers"],
};

function oneClickClient(sources: EventSource[]) {
  const calls: [string, unknown][] = [];
  return {
    calls,
    async listEventSources() {
      return sources;
    },
    async createEventSource(_workspaceId: string, request: unknown) {
      calls.push(["createEventSource", request]);
      return { source: { ...GITHUB, id: "source-new" } as EventSource };
    },
    async createScheduledTask(_workspaceId: string, request: any) {
      calls.push(["createScheduledTask", request]);
      return { id: "task-1", name: request.name } as any;
    },
  };
}

test("a one-click suggestion is added as it is, on the person's GitHub source", async () => {
  const client = oneClickClient([GITHUB]);
  const outcome = await addAgentSuggestedTrigger(t, {
    client,
    workspaceId: "ws",
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: MENTIONED,
    githubConnected: true,
    now: NOW,
  });
  expect(outcome.kind).toBe("created");
  expect(client.calls.map(([name]) => name)).toEqual(["createScheduledTask"]);
  const request = client.calls[0]![1] as any;
  expect(request.name).toBe("Bug fixer: Review when mentioned on a PR");
  expect(request).not.toHaveProperty("visibility");
  expect(request.agentConfig.agentId).toBe(AGENT.id);
  expect(request.agentConfig.prompt).toBe(MENTIONED.instructions);
  const triggers = request.events.triggers;
  expect(triggers.map((entry: any) => [entry.sourceId, entry.eventTypes])).toEqual([
    ["source-gh", ["issue_comment.created"]],
    ["source-gh", ["pull_request_review_comment.created"]],
  ]);
  expect(triggers[0].conditions).toContainEqual({
    field: "data.comment.author_association",
    op: "in",
    value: ["OWNER", "MEMBER", "COLLABORATOR"],
  });
});

test("a one-click suggestion adds the GitHub source it lacks, or asks to set up", async () => {
  const client = oneClickClient([]);
  const added = await addAgentSuggestedTrigger(t, {
    client,
    workspaceId: "ws",
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: MENTIONED,
    githubConnected: true,
    now: NOW,
  });
  expect(added.kind).toBe("created");
  expect(client.calls.map(([name]) => name)).toEqual(["createEventSource", "createScheduledTask"]);
  expect(
    (client.calls[1]![1] as any).events.triggers.every(
      (entry: any) => entry.sourceId === "source-new",
    ),
  ).toBe(true);

  const unconnected = oneClickClient([]);
  const waiting = await addAgentSuggestedTrigger(t, {
    client: unconnected,
    workspaceId: "ws",
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: MENTIONED,
    githubConnected: false,
    now: NOW,
  });
  expect(waiting.kind).toBe("needs_setup");
  expect(unconnected.calls).toEqual([]);
});

test("a pasted webhook waiting for its secret can be picked, and a short secret is refused", () => {
  const linear = {
    id: "source-linear",
    name: "Linear",
    kind: "webhook",
    adapter: "custom",
    format: { preset: "linear", signature: { scheme: "hmac_sha256" } },
    status: "blocked",
    statusReason: "Paste the signing secret Linear shows for this webhook.",
    statusReasonCode: "awaiting_secret",
    awaitingSigningSecret: true,
    mcp: null,
  } as unknown as EventSource;
  expect(agentTriggerAwaitsSecret(linear)).toBe(true);
  expect(agentTriggerAwaitsSecret({ ...linear, awaitingSigningSecret: false })).toBe(false);
  expect(agentTriggerAwaitsSecret(GITHUB)).toBe(false);
  expect(agentTriggerAwaitsSecret(undefined)).toBe(false);
  const option = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [linear],
    eventTriggers: true,
    githubConnected: true,
  }).find((entry) => entry.key === "source:source-linear");
  expect(option?.unavailable).toBeUndefined();
  // Any other blocked webhook still can't be picked.
  const other = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [{ ...linear, awaitingSigningSecret: false } as EventSource],
    eventTriggers: true,
    githubConnected: true,
  }).find((entry) => entry.key === "source:source-linear");
  expect(other?.unavailable).toBeDefined();
  const setup = { app: "Linear", secretName: "signing secret" };
  expect(agentTriggerSecretIssue("  short  ", setup)).toBe(
    "Paste the signing secret Linear shows.",
  );
  expect(agentTriggerSecretIssue("lin_wh_0123456789", setup)).toBeUndefined();
  // An app that can't sign shows no secret: the person pastes the one they added to the URL.
  // The server keeps such a secret only from 24 characters, so the form asks for that too.
  const own = { app: "Azure Monitor", secretName: "secret", ownSecret: true as const };
  const ownIssue = "Paste the secret you added to the URL, at least 24 letters and digits.";
  expect(agentTriggerSecretIssue("short", own)).toBe(ownIssue);
  expect(agentTriggerSecretIssue("a".repeat(23), own)).toBe(ownIssue);
  expect(agentTriggerSecretIssue(` ${"a".repeat(23)} `, own)).toBe(ownIssue);
  expect(agentTriggerSecretIssue("a".repeat(24), own)).toBeUndefined();
  // A secret the app shows keeps the shorter check.
  expect(agentTriggerSecretIssue("a".repeat(8), setup)).toBeUndefined();
});

test("the picker offers a schedule, the person's sources and every kind they can still add", () => {
  const options = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [GITHUB],
    eventTriggers: true,
    githubConnected: true,
  });
  const keys = options.map((option) => option.key);
  expect(keys[0]).toBe("schedule");
  expect(keys[1]).toBe("source:source-gh");
  // GitHub is offered once, as the person's source; every other kind of the catalog follows.
  expect(keys).not.toContain("new:github");
  for (const meta of eventSourceChoices(t)) {
    if (meta.choice !== "github") expect(keys).toContain(`new:${meta.choice}`);
  }
  const setupOf = (key: string) => options.find((option) => option.key === key)?.setup;
  expect(setupOf("new:slack")).toBe("create");
  expect(setupOf("new:workspace")).toBe("create");
  expect(setupOf("new:webhook")).toBe("create_webhook");
  expect(setupOf("new:linear")).toBe("create_pasted");
  expect(setupOf("new:sentry")).toBe("create_pasted");
  expect(setupOf("new:tailscale")).toBe("create_pasted");
  expect(setupOf("new:azure-monitor")).toBe("create_pasted");
  expect(setupOf("new:mcp")).toBe("add_source");
  expect(setupOf("new:gmail")).toBe("add_source");
  expect(options.find((option) => option.key === "new:webhook")?.label).toBe("Create a webhook");
  // Without GitHub connected, picking GitHub starts with connecting it.
  const unconnected = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [],
    eventTriggers: true,
    githubConnected: false,
  });
  expect(unconnected.find((option) => option.key === "new:github")?.setup).toBe("connect_github");
  // Where events don't run, only a schedule.
  expect(
    agentTriggerOptions(t, {
      choices: eventSourceChoices(t),
      sources: [GITHUB],
      eventTriggers: false,
      githubConnected: true,
    }).map((option) => option.key),
  ).toEqual(["schedule"]);
});

test("a paused or blocked source stands for its kind, unavailable, with why", () => {
  const paused = {
    ...GITHUB,
    status: "disabled",
    statusReason: null,
    statusReasonCode: "turned_off",
  } as unknown as EventSource;
  const options = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [paused],
    eventTriggers: true,
    githubConnected: true,
  });
  const tile = options.find((option) => option.key === "source:source-gh");
  expect(tile?.unavailable).toBe("Turned off.");
  // Its kind isn't offered again as new.
  expect(options.map((option) => option.key)).not.toContain("new:github");
  // An active source comes first and can be picked.
  const active = { ...GITHUB, id: "source-gh-2", name: "Other GitHub" } as EventSource;
  const both = agentTriggerOptions(t, {
    choices: eventSourceChoices(t),
    sources: [paused, active],
    eventTriggers: true,
    githubConnected: true,
  });
  expect(both.slice(1, 3).map((option) => [option.key, option.unavailable])).toEqual([
    ["source:source-gh-2", undefined],
    ["source:source-gh", "Turned off."],
  ]);
  // Blocked without a known code shows the server's sentence.
  const blocked = {
    ...paused,
    status: "blocked",
    statusReasonCode: null,
    statusReason: "Sign in again.",
  } as unknown as EventSource;
  expect(
    agentTriggerOptions(t, {
      choices: eventSourceChoices(t),
      sources: [blocked],
      eventTriggers: true,
      githubConnected: true,
    }).find((option) => option.key === "source:source-gh")?.unavailable,
  ).toBe("Sign in again.");
  // Blocked only through its automations, it is fixed in place, so it stays pickable.
  expect(
    agentTriggerOptions(t, {
      choices: eventSourceChoices(t),
      sources: [{ ...blocked, triggersBlocked: true }],
      eventTriggers: true,
      githubConnected: true,
    }).find((option) => option.key === "source:source-gh")?.unavailable,
  ).toBeUndefined();
});

test("a newly registered kind of source shows up in the picker without changes here", () => {
  const jira = "jira" as EventSourceChoice;
  const options = agentTriggerOptions(t, {
    choices: [
      ...eventSourceChoices(t),
      {
        choice: jira,
        name: "Jira",
        description: "Issues from Jira.",
        providerDomain: "atlassian.com",
        setup: "automatic",
        audience: "workspace",
      },
    ],
    // And a source of a kind this client doesn't know yet, from a newer server.
    sources: [
      { ...GITHUB, id: "source-new", kind: "newkind", name: "New kind" } as unknown as EventSource,
    ],
    eventTriggers: true,
    githubConnected: true,
  });
  expect(options.find((option) => option.key === "new:jira")).toEqual(
    expect.objectContaining({ label: "Jira", setup: "add_source" }),
  );
  expect(options.find((option) => option.key === "source:source-new")?.label).toBe("New kind");
});

test("a pick starts the default schedule or one trigger on its source, keeping the note", () => {
  const schedule = agentTriggerDraftForPick({ kind: "schedule" }, { note: "Hi", timeZone: "UTC" });
  expect(schedule.events.triggers).toEqual([]);
  expect(schedule.cadence?.rule.frequency).toBe("weekdays");
  expect(schedule.instructions).toBe("Hi");
  const event = agentTriggerDraftForPick({ kind: "source", sourceId: "source-gh" });
  expect(event.cadence).toBeNull();
  expect(event.events.triggers.map((trigger) => trigger.sourceId)).toEqual(["source-gh"]);
  expect(agentTriggerPickKey({ kind: "new", choice: "webhook" })).toBe("new:webhook");
});

test("it needs a schedule or an event, never a message", () => {
  const none = agentTriggerDraftForPick({ kind: "new", choice: "github" });
  expect(agentTriggerIssues(t, none, [], NOW).when).toBe("Choose when it starts.");
  const schedule = agentTriggerDraftForPick({ kind: "schedule" }, { timeZone: "UTC" });
  expect(agentTriggerIssues(t, schedule, [], NOW)).toEqual({});
});

test("it saves as a new chat with the agent each run, shared like the agent", () => {
  const draft = agentTriggerDraftFromSuggestion(SUGGESTION, { sources: [GITHUB] });
  const repository = {
    kind: "repository" as const,
    uri: "https://github.com/acme/app.git",
    ref: "main",
    provider: "github" as const,
    mountPath: "/workspace/repos/github.com/acme/app",
  };
  const shared = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: SUGGESTION,
    draft,
    resources: [repository],
    sources: [GITHUB],
    now: NOW,
  }) as Record<string, any>;
  expect(shared.name).toBe("Bug fixer: When an issue is labelled bug");
  // The server decides: the workspace, or Only me on a source only they see.
  expect(shared).not.toHaveProperty("visibility");
  // Unless the person chose to share it; an Only me agent's stays Only me.
  const shareWith = (visibility: "private" | "workspace") =>
    agentTriggerCreateRequest(t, {
      agent: { ...AGENT, visibility },
      draft: { ...draft, visibility: "workspace" },
      sources: [GITHUB],
      now: NOW,
    }) as { visibility?: string };
  expect(shareWith("workspace").visibility).toBe("workspace");
  expect(shareWith("private").visibility).toBe("private");
  expect(shared.runMode).toBe("new_session_per_run");
  expect(shared.agentConfig.agentId).toBe(AGENT.id);
  expect(shared.agentConfig.prompt).toBe(SUGGESTION.instructions);
  expect(shared.agentConfig.resources).toEqual([repository]);
  expect(shared.events.triggers[0].conditions).toEqual([
    { field: "data.label", op: "equals", value: "bug" },
  ]);
  // An organization agent's trigger is left to the server too; an Only me agent's is Only me.
  const organization = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "organization" },
    draft: { ...draft, instructions: "  " },
    sources: [GITHUB],
    now: NOW,
  }) as Record<string, any>;
  expect(organization).not.toHaveProperty("visibility");
  expect(organization.agentConfig.prompt).toBe(AGENT_TRIGGER_EVENT_MESSAGE);
  expect(organization.name).toStartWith("Bug fixer: ");
  const schedule = agentTriggerDraftForPick({ kind: "schedule" }, { timeZone: "UTC" });
  const personal = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "private" },
    draft: schedule,
    sources: [],
    now: NOW,
  }) as Record<string, any>;
  expect(personal.visibility).toBe("private");
  expect(personal.agentConfig.prompt).toBe(AGENT_TRIGGER_SCHEDULE_MESSAGE);
  expect(personal.schedule.type).toBe("calendar");
  expect(personal).not.toHaveProperty("runAs");
  // Runs as: The workspace is sent only when chosen.
  const workspace = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "workspace" },
    draft: schedule,
    sources: [],
    now: NOW,
    runAs: "workspace",
  }) as Record<string, any>;
  expect(workspace.runAs).toBe("workspace");
  expect(
    agentTriggerCreateRequest(t, {
      agent: { ...AGENT, visibility: "workspace" },
      draft: schedule,
      sources: [],
      now: NOW,
      runAs: "creator",
    }),
  ).not.toHaveProperty("runAs");
});

test("a suggestion's run policy reaches the saved automation, and only when it sets one", () => {
  const perPullRequest: AgentTemplateTrigger = {
    ...SUGGESTION,
    runPerSubject: true,
    quietSeconds: 120,
  };
  const draft = agentTriggerDraftFromSuggestion(perPullRequest, { sources: [GITHUB] });
  expect(draft.events).toMatchObject({ runPerSubject: true, quietSeconds: 120 });
  const request = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: perPullRequest,
    draft,
    sources: [GITHUB],
    now: NOW,
  }) as Record<string, any>;
  expect(request.events).toMatchObject({ runPerSubject: true, quietSeconds: 120 });
  const plain = agentTriggerCreateRequest(t, {
    agent: { ...AGENT, visibility: "workspace" },
    suggestion: SUGGESTION,
    draft: agentTriggerDraftFromSuggestion(SUGGESTION, { sources: [GITHUB] }),
    sources: [GITHUB],
    now: NOW,
  }) as Record<string, any>;
  expect("runPerSubject" in plain.events).toBe(false);
  expect("quietSeconds" in plain.events).toBe(false);
});

test("a trigger's runs can keep one chat or continue one of the agent's chats", () => {
  const draft = agentTriggerDraftFromSuggestion(SUGGESTION, { sources: [GITHUB] });
  const agent = { ...AGENT, visibility: "workspace" as const };
  const base = { agent, draft, sources: [GITHUB], now: NOW };
  const reusable = agentTriggerCreateRequest(t, {
    ...base,
    chat: { mode: "reusable_session" },
  }) as Record<string, any>;
  expect(reusable.runMode).toBe("reusable_session");
  expect(reusable.targetSessionId).toBeUndefined();
  expect(reusable.agentConfig.agentId).toBe(AGENT.id);
  const existing = agentTriggerCreateRequest(t, {
    ...base,
    chat: { mode: "existing_session", sessionId: "chat-1" },
  }) as Record<string, any>;
  expect(existing.runMode).toBe("existing_session");
  expect(existing.targetSessionId).toBe("chat-1");
  expect(agentTriggerChatWords(AGENT, { mode: "reusable_session" })).toBe(
    "Each run continues one chat with Bug fixer",
  );
});

test("a refused shared trigger says who can add one", () => {
  const forbidden = Object.assign(new Error("Opengeni API 403: missing permission"), {
    status: 403,
  });
  expect(agentTriggerSaveError(forbidden, "workspace")).toBe(AGENT_TRIGGER_SHARED_DENIED);
  expect(agentTriggerSaveError(forbidden, "private")).not.toBe(AGENT_TRIGGER_SHARED_DENIED);
});

test("a trigger that can't be Only me asks to be shared, also from a setup's answer", () => {
  const details = { code: "private_event_source_needs_audience" };
  const refused = Object.assign(new Error("Opengeni API 422"), { status: 422, details });
  expect(agentTriggerSaveError(refused, "workspace")).toBe(AGENT_TRIGGER_NEEDS_SHARING);
  const fromSetup = new Error("Its trigger isn't on.", { cause: { details } });
  expect(agentTriggerSaveError(fromSetup, "workspace")).toBe(AGENT_TRIGGER_NEEDS_SHARING);
});

test("a schedule refused because Personal workspaces are off says so, not that sharing is denied", () => {
  const sentence =
    "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.";
  const off = new OpenGeniApiError(
    403,
    JSON.stringify({
      error: {
        status: 403,
        code: "forbidden",
        message: sentence,
        details: { code: "personal_workspaces_off" },
      },
    }),
  );
  for (const visibility of ["workspace", "private"] as const) {
    for (const runAs of ["creator", "workspace", undefined] as const) {
      expect(agentTriggerSaveError(off, visibility, runAs)).toBe(sentence);
    }
  }
});

test("a ready-made agent missing a connection says what to connect, not a generic error", () => {
  const incomplete = new OpenGeniApiError(
    409,
    JSON.stringify({
      error: {
        status: 409,
        code: "conflict",
        message: "Connect GitHub to turn this on.",
        details: {
          code: "agent_setup_incomplete",
          missing: [{ kind: "connection", provider: "github.com", name: "GitHub" }],
        },
      },
    }),
  );
  expect(agentTriggerOnError(incomplete)).toBe("Connect GitHub to turn this on.");
  expect(agentTriggerSaveError(incomplete, "workspace")).toBe("Connect GitHub to turn this on.");
});

test("chosen repositories narrow only GitHub triggers; none chosen covers every repository", () => {
  const github = { ...newEventTriggerDraft("github-source"), eventTypes: ["pull_request.opened"] };
  const slack = { ...newEventTriggerDraft("slack-source"), eventTypes: ["message"] };
  const events = { triggers: [github, slack], once: false, maxRunsPerHour: 20 };
  const isGitHub = (trigger: { sourceId: string }) => trigger.sourceId === "github-source";

  expect(agentTriggerRepositoryEvents(events, isGitHub, [])).toBe(events);

  const one = agentTriggerRepositoryEvents(events, isGitHub, ["acme/api"]);
  expect(one.triggers[0]!.conditions.map(eventConditionFromDraft)).toEqual([
    { field: "data.repository.full_name", op: "equals", value: "acme/api" },
  ]);
  expect(one.triggers[1]!.conditions).toEqual([]);

  const several = agentTriggerRepositoryEvents(one, isGitHub, ["acme/api", "acme/web", "acme/api"]);
  expect(several.triggers[0]!.conditions.map(eventConditionFromDraft)).toEqual([
    { field: "data.repository.full_name", op: "in", value: ["acme/api", "acme/web"] },
  ]);
});

test("the full form's GitHub triggers start narrowed when they come onto a GitHub source", () => {
  const github = { ...newEventTriggerDraft("github-source"), eventTypes: ["pull_request.opened"] };
  const unpicked = newEventTriggerDraft("");
  const events = { triggers: [github, unpicked], once: false, maxRunsPerHour: 20 };
  const onGitHub = (trigger: { sourceId: string }) => trigger.sourceId.startsWith("github-");
  const repositoryOf = (trigger: { conditions: Parameters<typeof eventConditionFromDraft>[0][] }) =>
    trigger.conditions.map(eventConditionFromDraft);
  const narrowed = [
    { field: "data.repository.full_name", op: "equals" as const, value: "acme/api" },
  ];
  const none = new Map<string, string>();
  const start = (
    from: Parameters<typeof agentTriggerStartRepositoryEvents>[0],
    seeded: ReadonlyMap<string, string>,
    known: Parameters<typeof agentTriggerStartRepositoryEvents>[1] = onGitHub,
  ) => agentTriggerStartRepositoryEvents(from, known, ["acme/api"], seeded);

  // None chosen: nothing to narrow, and nothing is marked seen.
  const unchosen = agentTriggerStartRepositoryEvents(events, onGitHub, [], none);
  expect(unchosen.events).toBe(events);
  expect(unchosen.seeded).toBe(none);

  const first = start(events, none);
  expect([...first.seeded]).toEqual([[github.key, "github-source"]]);
  expect(repositoryOf(first.events.triggers[0]!)).toEqual(narrowed);
  expect(first.events.triggers[1]!.conditions).toEqual([]);

  // The person removes the condition: it stays removed.
  const again = start(events, first.seeded);
  expect(again.events).toBe(events);
  expect(again.seeded).toBe(first.seeded);

  // A trigger whose GitHub source is picked later is narrowed then.
  const picked = { ...events, triggers: [github, { ...unpicked, sourceId: "github-source" }] };
  const later = start(picked, first.seeded);
  expect([...later.seeded.keys()]).toEqual([github.key, unpicked.key]);
  expect(later.events.triggers[0]!.conditions).toEqual([]);
  expect(repositoryOf(later.events.triggers[1]!)).toEqual(narrowed);

  // Another kind of source and back: the change cleared the conditions, so it is narrowed again.
  const away = { ...events, triggers: [{ ...github, sourceId: "slack-source" }, unpicked] };
  const left = start(away, first.seeded);
  expect(left.events).toBe(away);
  expect(left.seeded.size).toBe(0);
  expect(repositoryOf(start(events, left.seeded).events.triggers[0]!)).toEqual(narrowed);

  // Another GitHub source clears the conditions too, so it is narrowed there as well.
  const other = { ...events, triggers: [{ ...github, sourceId: "github-other" }, unpicked] };
  const moved = start(other, first.seeded);
  expect(repositoryOf(moved.events.triggers[0]!)).toEqual(narrowed);
  expect(moved.seeded.get(github.key)).toBe("github-other");

  // A template's trigger seen before it had a source is the same trigger once it gets one.
  const template = {
    ...newEventTriggerDraft(""),
    templateSource: { kind: "github" as const },
  };
  const fromTemplate = { ...events, triggers: [template] };
  const templated = start(fromTemplate, none, () => true);
  expect(repositoryOf(templated.events.triggers[0]!)).toEqual(narrowed);
  const given = { ...events, triggers: [{ ...template, sourceId: "github-source" }] };
  const resolved = start(given, templated.seeded, () => true);
  expect(resolved.events).toBe(given);
  expect(resolved.seeded.get(template.key)).toBe("github-source");

  // While its source isn't known yet, what was seen is kept and nothing new is narrowed.
  const unknown = start(events, first.seeded, () => null);
  expect(unknown.events).toBe(events);
  expect(unknown.seeded).toBe(first.seeded);
  expect(start(events, none, () => null).seeded).toBe(none);

  // A trigger that already names repositories keeps its own condition.
  const own = agentTriggerRepositoryEvents(events, onGitHub, ["acme/web"]);
  const kept = start(own, none);
  expect([...kept.seeded.keys()]).toEqual([github.key]);
  expect(kept.events).toBe(own);
});

test("common triggers need GitHub unless its connection is off or the agent blocks it", () => {
  expect(agentUsesGitHub([], null)).toBe(true);
  expect(agentUsesGitHub([], false)).toBe(false);
  expect(
    agentUsesGitHub(
      [{ connector: "github.com", tool: "merge_pull_request", permission: "ask" }],
      true,
    ),
  ).toBe(true);
  expect(agentUsesGitHub([{ connector: "GitHub.com", permission: "block" }], true)).toBe(false);
  expect(availableCommonTriggers({ usesGitHub: false }).map((entry) => entry.key)).toEqual([
    "weekday_morning",
  ]);
});

test("offers put the agent's own suggestions first, skip what they cover or what is set up, and stop at three", () => {
  const mention: AgentTemplateTrigger = {
    name: "Review when mentioned on a PR",
    instructions: "Review it.",
    schedule: null,
    oneClick: true,
    triggers: availableCommonTriggers({ usesGitHub: true }).find(
      (entry) => entry.key === "mentioned_on_pull_request",
    )!.trigger.triggers,
  };
  const offers = agentTriggerOffers({
    templateSuggestions: [mention],
    usesGitHub: true,
    tasks: [],
  });
  expect(offers.map((offer) => offer.suggestion.name)).toEqual([
    "Review when mentioned on a PR",
    "When a pull request opens",
  ]);
  expect(offers[0]!.templateIndex).toBe(0);
  expect(offers[1]!.common).toBe("pull_request_opened");
  // A trigger already added under its name isn't offered again.
  expect(
    agentTriggerOffers({
      templateSuggestions: [SUGGESTION, mention],
      usesGitHub: true,
      tasks: [
        {
          name: "Bug fixer: Review when mentioned on a PR",
          schedule: { type: "manual" },
          events: null,
        } as never,
      ],
    }).map((offer) => offer.suggestion.name),
  ).toEqual(["When an issue is labelled bug", "When a pull request opens"]);
  expect(
    agentTriggerOffers({
      templateSuggestions: [SUGGESTION, SUGGESTION, mention],
      usesGitHub: true,
      tasks: null,
    }),
  ).toHaveLength(AGENT_TRIGGER_OFFERS_MAX);
});

test("a common trigger isn't offered again when an automation already listens to its events", () => {
  const task = {
    name: "PRs",
    schedule: { type: "manual" },
    events: {
      triggers: [{ eventTypes: ["pull_request.ready_for_review", "pull_request.opened"] }],
    },
  } as never;
  expect(
    agentTriggerOffers({ templateSuggestions: [], usesGitHub: true, tasks: [task] }).map(
      (offer) => offer.common,
    ),
  ).toEqual(["mentioned_on_pull_request"]);
});

test("named for an agent, a PR mention must also say its name", () => {
  const mention = availableCommonTriggers({ usesGitHub: true, agentName: " Bug fixer " }).find(
    (entry) => entry.key === "mentioned_on_pull_request",
  )!;
  for (const trigger of mention.trigger.triggers) {
    expect(trigger.conditions).toContainEqual({
      field: "data.comment.body",
      op: "contains",
      value: "Bug fixer",
    });
  }
  const unnamed = availableCommonTriggers({ usesGitHub: true }).find(
    (entry) => entry.key === "mentioned_on_pull_request",
  )!;
  expect(
    unnamed.trigger.triggers.flatMap((trigger) => trigger.conditions.map((c) => c.field)),
  ).not.toContain("data.comment.body");
});

test("a mention trigger's hint says the GitHub App's handle and what the comment must say", () => {
  // A ready-made agent's own trigger: any mention of the App starts it.
  expect(suggestionMentionHint(MENTIONED, "Opengeni", "@opengeni-ai")).toBe(
    "A comment that mentions @opengeni-ai",
  );
  // A common trigger also needs the agent's name in the comment.
  const common = availableCommonTriggers({ usesGitHub: true, agentName: "Bug fixer" }).find(
    (entry) => entry.key === "mentioned_on_pull_request",
  )!;
  expect(suggestionMentionHint(common.trigger, "Opengeni", "@opengeni-ai")).toBe(
    "A comment that mentions @opengeni-ai and says “Bug fixer”",
  );
  expect(mentionHint("Bug fixer", "Opengeni", "@opengeni-ai")).toBe(
    "A comment that mentions @opengeni-ai and says “Bug fixer”",
  );
  // Before the handle is known, the hint names the product, as it did.
  expect(suggestionMentionHint(common.trigger, "Acme")).toBe(
    "A comment that mentions Acme and says “Bug fixer”",
  );
  // A trigger that doesn't wait for a mention has no such hint.
  const opened = availableCommonTriggers({ usesGitHub: true }).find(
    (entry) => entry.key === "pull_request_opened",
  )!;
  expect(suggestionMentionHint(opened.trigger, "Opengeni", "@opengeni-ai")).toBeNull();
});

test("after a rename, the PR mention for the new name is offered again", () => {
  const old = availableCommonTriggers({ usesGitHub: true, agentName: "Reviewer" }).find(
    (entry) => entry.key === "mentioned_on_pull_request",
  )!;
  const task = {
    name: "Reviewer: When mentioned on a PR",
    schedule: { type: "manual" },
    events: { triggers: old.trigger.triggers },
  } as never;
  const offered = (agentName: string) =>
    agentTriggerOffers({ templateSuggestions: [], usesGitHub: true, agentName, tasks: [task] }).map(
      (offer) => offer.common,
    );
  expect(offered("reviewer")).not.toContain("mentioned_on_pull_request");
  expect(offered("Critic")).toContain("mentioned_on_pull_request");
});

test("a schedule isn't offered to every agent; Add automation's On a schedule sets one up", () => {
  const offered = (usesGitHub: boolean) =>
    agentTriggerOffers({ templateSuggestions: [], usesGitHub, tasks: [] }).map(
      (offer) => offer.common,
    );
  expect(offered(false)).toEqual([]);
  expect(offered(true)).not.toContain("weekday_morning");
  // An agent's own scheduled suggestion is still offered.
  const weekly: AgentTemplateTrigger = {
    name: "Every Monday",
    instructions: "Update dependencies.",
    schedule: { type: "calendar", hour: 9, minute: 0, daysOfWeek: ["MONDAY"] },
    triggers: [],
  } as never;
  expect(
    agentTriggerOffers({ templateSuggestions: [weekly], usesGitHub: false, tasks: [] }).map(
      (offer) => offer.suggestion.name,
    ),
  ).toEqual(["Every Monday"]);
});

test("a ready-made agent is offered only its own suggestions, minus ones it already has", () => {
  const offered = (tasks: never[]) =>
    agentTriggerOffers({
      templateSuggestions: [SUGGESTION],
      fromTemplate: true,
      usesGitHub: true,
      agentName: AGENT.name,
      tasks,
    }).map((offer) => offer.suggestion.name);
  // Bug fixer: no PR opening or PR mention on top of its issue trigger.
  expect(offered([])).toEqual(["When an issue is labelled bug"]);
  expect(
    offered([
      {
        name: "Bug fixer: When an issue is labelled bug",
        schedule: { type: "manual" },
        events: null,
      } as never,
    ]),
  ).toEqual([]);
  // An agent of its own still gets the common ones.
  expect(
    agentTriggerOffers({ templateSuggestions: [], usesGitHub: true, tasks: [] }).map(
      (offer) => offer.common,
    ),
  ).toEqual(["pull_request_opened", "mentioned_on_pull_request"]);
});
