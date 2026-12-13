import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// The Radix menu rendered in place, so its items can be read and clicked in happy-dom.
mock.module("../src/ui/dropdown-menu", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: Pass,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuLabel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuCheck: ({ checked }: { checked: boolean }) => (checked ? <span>✓</span> : null),
    DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
      <button type="button" role="menuitem" onClick={() => onSelect?.()}>
        {children}
      </button>
    ),
  };
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const kit = await import("./agents-test-kit");
const model = await import("../src/app/components/agents/agent-setup-model");
const { AgentSetupPage } = await import("../src/app/components/agents/agent-setup-page");
const { newSessionAgentSuggestions } =
  await import("../src/app/components/agents/agent-setup-offers");
const { NewSessionAgentSuggestions } =
  await import("../src/app/components/agents/new-session-agent-suggestions");
const review = await import("../src/app/components/agents/agent-setup-review");
const { invalidateSharedQueries } = await import("../src/app/lib/shared-query");
const { buildCreateSessionRequest } = await import("../src/app/lib/session-create");
const optimizer = (await import("../../core/src/agent-templates/optimizer.agent.json")).default;
const incident = (await import("../../core/src/agent-templates/incident-responder.agent.json"))
  .default;

const { WORKSPACE_ID, makeAgent, fakeAgentsClient, appContext, AgentsTestHost } = kit;
const AgentSetupReview = review.default;

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

let mounted: { unmount: () => void; container: HTMLElement } | null = null;
async function unmount() {
  const current = mounted;
  if (!current) return;
  await act(async () => current.unmount());
  current.container.remove();
  mounted = null;
}
afterEach(async () => {
  await unmount();
  window.localStorage.clear();
});

async function flush() {
  for (let index = 0; index < 6; index += 1) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  }
}

async function render(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = { unmount: () => root.unmount(), container };
  await act(async () => root.render(node));
  await flush();
  return container;
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) =>
      element.textContent?.trim() === name || element.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

function setupContext(client: object, patch: Record<string, unknown> = {}) {
  return appContext(client, {
    accessContext: {
      subjectId: "user-me",
      subjectLabel: "Maja",
      workspaceGrants: [
        {
          workspaceId: WORKSPACE_ID,
          subjectId: "user-me",
          permissions: ["sessions:read", "sessions:create", "scheduled_tasks:manage"],
        },
      ],
      accountGrants: [],
    },
    workspaceMcpCatalogReady: true,
    workspaceCapabilityCatalog: [],
    githubStatus: { status: "unbound" },
    ...patch,
  });
}

const TOOLS = [
  { key: "github.com", name: "GitHub", logo: null, why: null, connected: false },
  { key: "linear.app", name: "Linear", logo: null, why: null, connected: true },
  { key: "slack.com", name: "Slack", logo: null, why: null, connected: false },
];

// --- What the choices say ------------------------------------------------------

test("a ready-made agent starts on its job's own suggestion, with its connected tools on", () => {
  const weekly = model.initialAgentSetupChoice({
    template: optimizer as never,
    tools: TOOLS,
    timeZone: "Europe/Oslo",
  });
  expect(weekly.when.kind).toBe("schedule");
  expect(model.agentSetupWhenSentence(weekly.when, [])).toBe("Every Monday at 09:00");
  // GitHub isn't connected, so it starts off: tools are optional.
  expect(weekly.tools).toEqual([]);
  expect(weekly.updates).toBeNull();
  const connected = model.initialAgentSetupChoice({
    template: optimizer as never,
    tools: TOOLS.map((tool) => ({ ...tool, connected: true })),
    timeZone: "Europe/Oslo",
  });
  expect(connected.tools).toEqual(["github.com"]);
  const alerts = model.initialAgentSetupChoice({
    template: incident as never,
    tools: TOOLS,
    timeZone: "Europe/Oslo",
  });
  expect(alerts.when).toEqual({ kind: "event", key: "template:0" });
  // A described agent uses the tools its words name.
  const described = model.initialAgentSetupChoice({
    template: null,
    tools: TOOLS,
    timeZone: "UTC",
    describe: "Flag Linear issues with no owner",
  });
  expect(described).toEqual({ when: { kind: "manual" }, tools: ["linear.app"], updates: null });
  // ...and starts on the schedule its words name.
  const friday = model.initialAgentSetupChoice({
    template: null,
    tools: TOOLS,
    timeZone: "UTC",
    describe: "Post a summary of merged pull requests to Slack every Friday",
  });
  expect(friday.when).toEqual({
    kind: "schedule",
    cadence: { rule: { frequency: "weekly", days: ["fri"], time: "09:00" }, timeZone: "UTC" },
  });
  expect(friday.tools).toEqual(["slack.com"]);
});

test("only missing connections are asked for, and Slack once for tools and updates", () => {
  const choice = {
    when: { kind: "manual" as const },
    tools: ["github.com", "linear.app", "slack.com"],
    updates: "#ops",
  };
  expect(model.agentSetupToConnect(choice, TOOLS).map((tool) => tool.key)).toEqual([
    "github.com",
    "slack.com",
  ]);
  expect(
    model.agentSetupToConnect({ ...choice, tools: ["linear.app"] }, TOOLS).map((tool) => tool.key),
  ).toEqual(["slack.com"]);
  expect(model.agentSetupToConnect({ ...choice, tools: [], updates: null }, TOOLS)).toEqual([]);
  expect(model.agentSetupChoiceMessage({ ...choice, tools: [] }, [], TOOLS)).toBe(
    "Only when you ask. No tools: I'll share what to look at here. Send updates to #ops in Slack.",
  );
  expect(model.agentSetupChannel("  ##ops ")).toBe("#ops");
});

test("a choice survives the session's metadata and a change kept on this device", () => {
  const choice = model.initialAgentSetupChoice({
    template: optimizer as never,
    tools: TOOLS,
    timeZone: "Europe/Oslo",
  });
  const session = {
    metadata: {
      agentSetup: JSON.parse(JSON.stringify({ v: 1, templateKey: "optimizer", choice })),
    },
  };
  expect(model.agentSetupOf(session)).toEqual({ v: 1, templateKey: "optimizer", choice });
  expect(model.agentSetupOf({ metadata: { agentSetup: { v: 2 } } })).toBeNull();
  expect(model.agentSetupOf({ metadata: {} })).toBeNull();
  const changed = { ...choice, when: { kind: "manual" as const } };
  model.writeAgentSetupChoice("s1", changed);
  expect(model.readAgentSetupChoice("s1", choice)).toEqual(changed);
  expect(model.readAgentSetupChoice("s2", choice)).toEqual(choice);
});

test("a new chat carries a setup's metadata and profile, and an agent's avatar still wins", () => {
  const base = {
    currentResources: [],
    submission: { text: "Every Monday at 09:00." },
    selectedTools: [],
    defaultModel: "model",
    defaultReasoningEffort: "medium",
    defaultLatencyMode: "standard",
    clientEventId: "c",
    idempotencyKey: "i",
  } as unknown as Parameters<typeof buildCreateSessionRequest>[0];
  const request = buildCreateSessionRequest({
    ...base,
    profile: { title: "Set up Optimizer" },
    metadata: { agentSetup: { v: 1 } },
  });
  expect(request.profile).toEqual({ title: "Set up Optimizer" });
  expect(request.metadata).toEqual({ agentSetup: { v: 1 } });
  const plain = buildCreateSessionRequest(base);
  expect("metadata" in plain).toBe(false);
  expect("profile" in plain).toBe(false);
});

// --- The setup page --------------------------------------------------------------

test("setup shows one sentence for when it runs, details only on Change, and optional tools", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const starts: unknown[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async (start) => {
          starts.push(start);
          return true;
        }}
        footer="Uses Model · Opengeni credits"
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  expect(card).not.toBeNull();
  // The job's description shows once, in the header.
  expect(
    (container.textContent ?? "").split("Finds cost, performance and CI improvements").length - 1,
  ).toBe(1);
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).toBe(
    "Every Monday at 09:00",
  );
  expect(card.querySelector("[data-setup-when]")).toBeNull();
  await act(async () => button(card, "Change").click());
  expect(card.querySelector("[data-setup-when]")).not.toBeNull();
  await act(async () => button(card, "Done").click());
  expect(card.querySelector("[data-setup-when]")).toBeNull();
  // GitHub is suggested, off until switched on; with no tools it's an ordinary chat.
  expect(card.querySelector("[data-setup-tool='github.com']")).not.toBeNull();
  expect(card.querySelector("[data-setup-no-tools]")).not.toBeNull();
  expect(card.textContent).not.toMatch(/paste/iu);
  // Slack updates are off by default.
  const updates = card.querySelector<HTMLElement>("[data-setup-updates] [role='switch']")!;
  expect(updates.getAttribute("aria-checked")).toBe("false");
  expect(card.querySelector("[data-setup-updates-channel]")).toBeNull();
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  expect(starts).toHaveLength(1);
  const start = starts[0] as {
    text: string;
    instructions: string;
    profile: { title: string };
    metadata: { agentSetup: unknown };
  };
  expect(start.text).toBe("Every Monday at 09:00. Use GitHub.");
  expect(start.profile.title).toBe("Set up Optimizer");
  expect(start.metadata.agentSetup).toMatchObject({
    v: 1,
    templateKey: "optimizer",
    choice: { tools: ["github.com"], updates: null, when: { kind: "schedule" } },
  });
  // Only GitHub is missing, so only GitHub is asked for; nothing is turned on in the chat.
  expect(start.instructions).toContain("Not connected yet: GitHub.");
  expect(start.instructions).toContain("don't turn anything on");
});

test("tool search puts names that start with the search first", () => {
  const names = ["Berlin Group", "Inline", "Linear", "Linkly", "Google Cloud Billing"];
  const options = names.map((label) => ({ label }));
  expect(model.rankToolMatches(options, "lin").map((option) => option.label)).toEqual([
    "Linear",
    "Linkly",
    "Berlin Group",
    "Inline",
    "Google Cloud Billing",
  ]);
  expect(model.rankToolMatches(options, "cloud")[0]!.label).toBe("Google Cloud Billing");
  expect(model.rankToolMatches(options, "")).toBe(options);
});

test("Slack updates need a channel before Continue", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  await act(async () =>
    card.querySelector<HTMLElement>("[data-setup-updates] [role='switch']")!.click(),
  );
  expect(card.querySelector("[data-setup-updates-channel]")).not.toBeNull();
  expect(button(card, "Continue").disabled).toBe(true);
  expect(card.textContent).toContain("Name the Slack channel for updates.");
});

// --- New session's suggestions -------------------------------------------------

test("New session suggests Optimizer and Incident responder until each is added: 2, then 1, then 0", async () => {
  expect(newSessionAgentSuggestions(null)).toBeNull();
  const client = fakeAgentsClient([], { templates: [incident, optimizer] });
  // Nothing shows until both reads are in.
  const listAgents = client.listAgents.bind(client);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  client.listAgents = async (workspaceId: string, request: { filter?: string } = {}) => {
    await held;
    return listAgents(workspaceId, request);
  };
  const container = await render(
    <AgentsTestHost context={setupContext(client)} path={`/workspaces/${WORKSPACE_ID}/sessions`}>
      <NewSessionAgentSuggestions workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-ready-made-agent]")).toBeNull();
  await act(async () => release());
  await flush();
  const keys = () =>
    [...container.querySelectorAll<HTMLElement>("[data-ready-made-agent]")].map(
      (card) => card.dataset.readyMadeAgent,
    );
  expect(keys()).toEqual(["optimizer", "incident-responder"]);
  const first = container.querySelector<HTMLAnchorElement>("[data-ready-made-agent='optimizer']")!;
  expect(first.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/agents/setup?template=optimizer`,
  );
  expect(first.textContent).toContain("Suggested: every Monday at 09:00");
  await act(async () => {
    await client.createAgentFromTemplate(WORKSPACE_ID, "optimizer");
    await invalidateSharedQueries(client, ["agent-setup"]);
  });
  await flush();
  expect(keys()).toEqual(["incident-responder"]);
  await act(async () => {
    await client.createAgentFromTemplate(WORKSPACE_ID, "incident-responder");
    await invalidateSharedQueries(client, ["agent-setup"]);
  });
  await flush();
  expect(keys()).toEqual([]);
  expect(container.querySelector("[data-new-session-agent-suggestions]")).toBeNull();
});

// --- The review in the setup chat ------------------------------------------------

function setupSession(choice: unknown, patch: Record<string, unknown> = {}) {
  return {
    id: "55555555-5555-4555-8555-000000000001",
    workspaceId: WORKSPACE_ID,
    status: "idle",
    metadata: { agentSetup: { v: 1, templateKey: "optimizer", choice } },
    createdBy: { kind: "subject", subjectId: "user-me" },
    createdAt: "2026-09-01T09:00:00.000Z",
    ...patch,
  } as never;
}

const WEEKLY = {
  when: {
    kind: "schedule",
    cadence: {
      rule: { frequency: "weekly", days: ["mon"], time: "09:00" },
      timeZone: "Europe/Oslo",
    },
  },
  tools: ["github.com"],
  updates: "#eng",
};

test("the review waits for the chat's turn, then Turn on adds the agent and its one schedule", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const sent: string[] = [];
  const onSend = async (text: string) => {
    sent.push(text);
    return null;
  };
  const running = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY, { status: "running" })}
        events={[]}
        onSend={onSend}
      />
    </AgentsTestHost>,
  );
  expect(running.querySelector("[data-agent-setup-review]")).toBeNull();
  await unmount();
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={onSend}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.textContent).toContain("How Optimizer runs");
  expect(panel.textContent).toContain("Nothing runs until you turn it on.");
  expect(panel.querySelector("[data-review-when]")?.textContent).toBe("Every Monday at 09:00");
  expect(panel.textContent).toContain("posts to #eng in Slack");
  expect(panel.querySelector("[data-review-tool='github.com']")?.textContent).toContain(
    "Not connected",
  );
  // Its guardrail on GitHub shows as an approval.
  expect(panel.querySelector("[data-review-rule]")?.textContent).toContain("Merge a pull request");
  expect(client.calls.some((call) => call[0] === "createAgentFromTemplate")).toBe(false);
  await act(async () => button(panel, "Turn on").click());
  await flush();
  expect(client.calls.filter((call) => call[0] === "createAgentFromTemplate")).toHaveLength(1);
  const created = client.calls.find((call) => call[0] === "createScheduledTask")?.[2] as {
    agentConfig: { agentId: string };
    instructions?: string;
    schedule: { type: string };
  };
  expect(created.agentConfig.agentId).toBeTruthy();
  expect(created.schedule.type).toBe("calendar");
  expect(JSON.stringify(created)).toContain("post a short update to #eng in Slack");
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Optimizer is on.",
  );
  expect(sent).toEqual([]);
  // Opened again, the chat finds the agent it added and never adds a second.
  await unmount();
  const again = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={onSend}
      />
    </AgentsTestHost>,
  );
  expect(again.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(again.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Optimizer is added.",
  );
  expect(client.calls.filter((call) => call[0] === "createAgentFromTemplate")).toHaveLength(1);
});

test("a trigger that fails to save leaves the added agent, and says its trigger isn't on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] }) as ReturnType<
    typeof fakeAgentsClient
  > & { createScheduledTask: () => Promise<never> };
  client.createScheduledTask = async () => {
    throw new Error("Event triggers are not enabled on this deployment");
  };
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Turn on").click());
  await flush();
  expect(client.calls.filter((call) => call[0] === "createAgentFromTemplate")).toHaveLength(1);
  const done = container.querySelector("[data-agent-setup-done]")?.textContent ?? "";
  expect(done).toContain("Optimizer is added.");
  expect(done).toContain("Its trigger isn't on yet.");
});

test("Change reopens setup with the choices kept and tells the chat what changed", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async (text) => {
          sent.push(text);
          return null;
        }}
      />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Change").click());
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).toBe(
    "Every Monday at 09:00",
  );
  expect(
    card.querySelector<HTMLElement>("[data-setup-tool='github.com']")?.getAttribute("aria-checked"),
  ).toBe("true");
  expect(card.querySelector<HTMLInputElement>("[data-setup-updates-channel]")?.value).toBe("#eng");
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  expect(sent).toEqual([
    "Changed: Every Monday at 09:00. No tools: I'll share what to look at here. Send updates to #eng in Slack.",
  ]);
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-review-no-tools]")).not.toBeNull();
  // Without GitHub, its GitHub guardrail doesn't apply.
  expect(panel.querySelector("[data-review-rule]")).toBeNull();
});

test("someone else's setup chat shows no review", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupReview
        session={setupSession(WEEKLY, { createdBy: { kind: "subject", subjectId: "user-other" } })}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  expect(container.textContent).toBe("");
});

test("the setup chat's agent is the one its person added from its template since it started", () => {
  const agents = [
    makeAgent({ templateKey: "optimizer", createdAt: "2026-08-01T00:00:00.000Z" }),
    makeAgent({ templateKey: "optimizer", createdBySubjectId: "user-other" }),
    makeAgent({ templateKey: "optimizer", id: "match" as never }),
  ];
  expect(
    review.agentFromSetup(agents, {
      templateKey: "optimizer",
      subjectId: "user-me",
      since: "2026-09-01T00:00:00.000Z",
    }),
  ).toBe("match");
  expect(
    review.agentFromSetup(agents, {
      templateKey: "incident-responder",
      subjectId: "user-me",
      since: "2026-09-01T00:00:00.000Z",
    }),
  ).toBeNull();
});
