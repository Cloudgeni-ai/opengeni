import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import { agentSetupRemovesAccess } from "@opengeni/contracts";
import type { AgentSetupStart } from "../src/app/components/agents/agent-setup-page";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// The Radix menu rendered in place, so its items can be read and clicked in happy-dom.
mock.module("../src/ui/dropdown-menu", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Item = ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={() => onSelect?.()}>
      {children}
    </button>
  );
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: Pass,
    DropdownMenuPortal: Pass,
    DropdownMenuGroup: Pass,
    DropdownMenuRadioGroup: Pass,
    DropdownMenuSub: Pass,
    DropdownMenuSubTrigger: Pass,
    DropdownMenuSubContent: Pass,
    DropdownMenuMeta: Pass,
    DropdownMenuNote: Pass,
    DropdownMenuShortcut: Pass,
    DropdownMenuCheckboxItem: Item,
    DropdownMenuRadioItem: Item,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuLabel: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuCheck: ({ checked }: { checked: boolean }) => (checked ? <span>✓</span> : null),
    DropdownMenuItem: Item,
  };
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const kit = await import("./agents-test-kit");
const { OpenGeniApiError } = await import("@opengeni/sdk");
const model = await import("../src/app/components/agents/agent-setup-model");
const { AgentSetupPage } = await import("../src/app/components/agents/agent-setup-page");
const { featuredReadyMade, FEATURED_READY_MADE_AGENTS } =
  await import("../src/app/components/agents/agent-setup-offers");
const { NewSessionAgentSuggestions } =
  await import("../src/app/components/agents/new-session-agent-suggestions");
const review = await import("../src/app/components/agents/agent-setup-review");
const { invalidateSharedQueries } = await import("../src/app/lib/shared-query");
const { buildCreateSessionRequest } = await import("../src/app/lib/session-create");
const sessionTools = await import("../src/app/lib/session-tools");
const contracts = await import("@opengeni/contracts");
const optimizer = (await import("../../core/src/agent-templates/optimizer.agent.json")).default;
const incident = (await import("../../core/src/agent-templates/incident-responder.agent.json"))
  .default;
const reviewer = (await import("../../core/src/agent-templates/pr-reviewer.agent.json")).default;
const triage = (await import("../../core/src/agent-templates/triage.agent.json")).default;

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

/** Opens the menu showing `current` and picks `option`; returns what it offered. */
async function choose(container: HTMLElement, current: string, option: string) {
  const trigger = [...container.querySelectorAll<HTMLElement>("[role='combobox']")].find((entry) =>
    entry.textContent?.includes(current),
  );
  if (!trigger) throw new Error(`No menu showing ${current}`);
  await act(async () => trigger.click());
  await flush();
  const items = [...document.querySelectorAll<HTMLElement>("[role='option']")];
  const offered = items.map((entry) => entry.textContent ?? "");
  const item = items.find((entry) => entry.textContent?.startsWith(option));
  if (!item) throw new Error(`No option ${option}`);
  await act(async () => item.click());
  await flush();
  return offered;
}

/** Types into a controlled input as a person would. */
function setInputValue(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setValue.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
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
          permissions: [
            "sessions:read",
            "sessions:create",
            "scheduled_tasks:manage",
            "scheduled_tasks:run",
          ],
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

/** A connection this workspace offers, as the capability catalog lists it. */
function catalogItem(domain: string, name: string, enabled: boolean) {
  return {
    id: `cap-${domain}`,
    name,
    kind: "mcp",
    source: "integration",
    enabled,
    providerDomain: domain,
    connectionRef: { providerDomain: domain },
    tools: [{ kind: "mcp", id: domain }],
    metadata: {},
  };
}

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
  // Starting on a pull request opening listens to GitHub, so GitHub starts on
  // even before it's connected (its Connect card asks for it).
  const reviews = model.initialAgentSetupChoice({
    template: reviewer as never,
    tools: TOOLS,
    timeZone: "Europe/Oslo",
  });
  expect(reviews.when).toEqual({ kind: "event", key: "template:0" });
  expect(reviews.tools).toContain("github.com");
  // Where events don't run, it starts on no event, and nothing is turned on for one.
  const offline = model.initialAgentSetupChoice({
    template: reviewer as never,
    tools: TOOLS,
    timeZone: "Europe/Oslo",
    eventsEnabled: false,
  });
  expect(offline.when.kind).not.toBe("event");
  expect(offline.tools).toEqual([]);
  // A described agent uses the tools its words name.
  const described = model.initialAgentSetupChoice({
    template: null,
    tools: TOOLS,
    timeZone: "UTC",
    describe: "Flag Linear issues with no owner",
  });
  expect(described).toEqual({
    when: { kind: "manual" },
    tools: ["linear.app"],
    updates: null,
    repositories: [],
    scope: null,
    approvals: [],
    posts: null,
  });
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
    updates: { channel: "#ops" },
    repositories: [],
    scope: null,
    approvals: [],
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
  // Scope isn't asked for any more; what a reviewer posts is said.
  expect(
    model.agentSetupChoiceMessage(
      { ...choice, tools: ["linear.app"], scope: "Payments", posts: "critical" },
      [],
      TOOLS,
    ),
  ).toBe(
    "Only when you ask. Use Linear. Post critical issues only. Send updates to #ops in Slack.",
  );
  // Another event is picked when it's turned on: the message asks for help choosing it.
  expect(
    model.agentSetupChoiceMessage(
      { ...choice, when: { kind: "event", key: "other" }, updates: null, tools: ["linear.app"] },
      model.agentSetupEvents(null),
      TOOLS,
    ),
  ).toBe("Help me choose the event that should start it. Use Linear.");
  expect(model.agentSetupChannel("  ##ops ")).toBe("#ops");
});

test("a choice survives the session's metadata, older stored updates included", () => {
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
  // Updates once stored as the channel alone read as the channel.
  expect(
    model.parseAgentSetupChoice({ when: { kind: "manual" }, tools: [], updates: "#eng" }),
  ).toEqual({
    when: { kind: "manual" },
    tools: [],
    updates: { channel: "#eng" },
    repositories: [],
    scope: null,
    approvals: [],
    posts: null,
  });
  // Approvals keep only well-formed rules.
  expect(
    model.parseAgentSetupChoice({
      when: { kind: "manual" },
      tools: [],
      approvals: [
        { connector: "github.com", tool: "create_pull_request", permission: "allow" },
        { connector: "github.com", tool: "x", permission: "maybe" },
      ],
    })?.approvals,
  ).toEqual([{ connector: "github.com", tool: "create_pull_request", permission: "allow" }]);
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

test("New agent features PR reviewer, Optimizer and Incident responder; another ready-made agent's link still opens its setup", async () => {
  const client = fakeAgentsClient([], { templates: [triage, reviewer, incident, optimizer] });
  const page = (templateKey?: string) => (
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey={templateKey}
        startChat={async () => true}
      />
    </AgentsTestHost>
  );
  const container = await render(page());
  await flush();
  const cards = [...container.querySelectorAll<HTMLElement>("[data-ready-made-agent]")];
  expect(cards.map((card) => card.dataset.readyMadeAgent)).toEqual([
    "pr-reviewer",
    "optimizer",
    "incident-responder",
  ]);
  const linked = await render(page("triage"));
  await flush();
  expect(linked.querySelector("[data-agent-setup-card]")).not.toBeNull();
  expect(linked.querySelector("h1")?.textContent).toContain("Triage");
});

test("a ready-made agent already here offers one short Open, named in full for assistive tech", async () => {
  const client = fakeAgentsClient(
    [makeAgent({ id: "agent-optimizer" as never, templateKey: "optimizer", name: "Optimizer" })],
    { templates: [optimizer] },
  );
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  await flush();
  await flush();
  const open = container.querySelector<HTMLElement>("[data-agent-setup-open]")!;
  expect(open.textContent).toBe("Open");
  expect(open.getAttribute("aria-label")).toBe("Open Optimizer");
});

test("setup asks when it runs in one sentence and what it has access to, with more one + away", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const starts: unknown[] = [];
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        workspaceCapabilityCatalog: [
          catalogItem("sentry.io", "Sentry", true),
          catalogItem("honeycomb.io", "Honeycomb", false),
          catalogItem("axiom.co", "Axiom", false),
          catalogItem("supabase.com", "Supabase", false),
          catalogItem("neon.com", "Neon Postgres", false),
          catalogItem("pscale.dev", "PlanetScale", false),
          catalogItem("linear.app", "Linear", true),
          // Not in the template, but connected here and named like a source.
          catalogItem("grafana.example.com", "Grafana Production", true),
        ],
      })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async (start) => {
          starts.push(start);
          return true;
        }}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  expect(card).not.toBeNull();
  // No model line: it can't be changed here.
  expect(card.textContent).not.toMatch(/Uses /u);
  // The job's description shows once, in the header.
  expect(
    (container.textContent ?? "").split("Finds cost, performance and CI improvements").length - 1,
  ).toBe(1);
  // When should it run? One sentence, with its time zone; the editor opens on Change.
  expect(card.textContent).toContain("When should it run?");
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).toMatch(
    /^Every Monday at 09:00, /u,
  );
  expect(card.querySelector("[data-setup-when]")).toBeNull();
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  const segments = [...card.querySelectorAll<HTMLElement>("[data-setup-when] [role='radio']")];
  expect(segments.map((entry) => entry.textContent)).toEqual(["Event", "Schedule", "When asked"]);
  expect(segments[1]!.getAttribute("aria-checked")).toBe("true");
  expect(segments[0]!.getAttribute("aria-disabled")).toBe("true");
  expect(card.querySelector("[data-setup-when-summary]")).toBeNull();
  // Its job has no event of its own, so there is nothing more to say about events.
  expect(card.querySelector("[data-setup-events-off]")).toBeNull();
  // What should it have access to? Its own connection, a connected provider its
  // sources name (on), then what's connected here that fits a source only by
  // name (Grafana, with no catalog entry for it): suggested, off until chosen.
  expect(card.textContent).toContain("What should it have access to?");
  const rows = () =>
    [...card.querySelectorAll<HTMLElement>("[data-setup-access] [data-setup-tool]")].map(
      (entry) => [entry.dataset.setupTool, entry.getAttribute("aria-checked")],
    );
  expect(rows()).toEqual([
    ["github.com", "false"],
    ["sentry.io", "true"],
    ["grafana.example.com", "false"],
  ]);
  expect(card.textContent).toContain("Logs and traces");
  // Vendors it could use aren't listed up front.
  expect(card.querySelector("[data-setup-tool='supabase.com']")).toBeNull();
  expect(card.querySelector("[data-setup-source]")).toBeNull();
  // One + adds the rest: each source's tools under its name, then other tools.
  const trigger = card.querySelector<HTMLElement>("[aria-label='Add a tool']")!;
  expect(card.querySelectorAll("[aria-label='Add a tool']")).toHaveLength(1);
  await act(async () => trigger.click());
  await flush();
  const menu = document.body.textContent ?? "";
  for (const heading of ["Query analytics", "Other tools"]) expect(menu).toContain(heading);
  const offered = [...document.querySelectorAll<HTMLElement>("[role='option']")].map(
    (entry) => entry.textContent ?? "",
  );
  const at = (name: string) => offered.findIndex((entry) => entry.includes(name));
  expect(at("Honeycomb")).toBeGreaterThanOrEqual(0);
  expect(at("Honeycomb")).toBeLessThan(at("Supabase"));
  expect(at("Supabase")).toBeLessThan(at("Linear"));
  const neon = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((entry) =>
    entry.textContent?.includes("Neon Postgres"),
  )!;
  await act(async () => neon.click());
  await flush();
  // Added and on, said as not connected yet: the chat connects it.
  const neonRow = card.querySelector<HTMLElement>("[data-setup-tool='neon.com']")!;
  expect(neonRow.getAttribute("aria-checked")).toBe("true");
  expect(neonRow.closest("li")?.textContent).toContain("Not connected");
  // No tools: an ordinary chat.
  for (const key of ["sentry.io", "neon.com"]) {
    await act(async () => card.querySelector<HTMLElement>(`[data-setup-tool='${key}']`)!.click());
  }
  expect(card.querySelector("[data-setup-no-tools]")).not.toBeNull();
  expect(card.textContent).not.toMatch(/paste/iu);
  // Reporting is one switch: it always reports in Opengeni, Slack is the extra.
  const updates = card.querySelector<HTMLElement>("[data-setup-updates-switch]")!.closest("li")!;
  expect(updates.querySelector("h3")).toBeNull();
  // Its logo (a letter here, with no image) and the one switch, nothing else.
  expect(updates.textContent?.endsWith("Also post to Slack")).toBe(true);
  expect(updates.querySelectorAll("[role='switch']")).toHaveLength(1);
  expect(card.textContent).not.toMatch(/Where should it report|In Opengeni|reports in its chat/u);
  expect(updates.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("false");
  expect(card.querySelector("[data-setup-updates-channel]")).toBeNull();
  // Only a reviewer is asked what it posts.
  expect(card.querySelector("[data-setup-posts]")).toBeNull();
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click());
  // Its repositories sit right under GitHub's row, with no hairline between.
  const repositories = card.querySelector<HTMLElement>("[data-setup-repositories]")!;
  expect(repositories.className).toContain("before:hidden");
  expect(
    repositories.previousElementSibling?.querySelector("[data-setup-tool='github.com']"),
  ).not.toBeNull();
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='neon.com']")!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  expect(starts).toHaveLength(1);
  const start = starts[0] as {
    text: string;
    instructions: string;
    profile: { title: string };
    metadata: { agentSetup: unknown };
  };
  expect(start.text).toBe("Every Monday at 09:00. Use GitHub and Neon Postgres.");
  expect(start.profile.title).toBe("Set up Optimizer");
  expect(start.metadata.agentSetup).toMatchObject({
    v: 1,
    templateKey: "optimizer",
    choice: { tools: ["github.com", "neon.com"], updates: null, when: { kind: "schedule" } },
  });
  // Only what isn't connected is asked for; nothing is turned on in the chat.
  expect(start.instructions).toContain("Not connected yet: GitHub and Neon Postgres.");
  expect(start.instructions).toContain("don't turn anything on");
});

test("at most 20 tools: the rest can't be switched on, and the card says why", async () => {
  const many = Array.from({ length: 22 }, (_, index) =>
    catalogItem(`tool${index}.example.com`, `Tool ${index}`, true),
  );
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const container = await render(
    <AgentsTestHost context={setupContext(client, { workspaceCapabilityCatalog: many })}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  for (let index = 0; index < 20; index += 1) {
    const trigger = card.querySelector<HTMLElement>("[aria-label='Add a tool']")!;
    await act(async () => trigger.click());
    await flush();
    const all = [...document.querySelectorAll<HTMLElement>("[role='option']")];
    const option = all.find((entry) => entry.textContent?.endsWith(`Tool ${index}Connected`));
    if (!option) throw new Error(`${index}: ${all.map((entry) => entry.textContent).join("|")}`);
    await act(async () => option.click());
    await flush();
  }
  expect(card.querySelectorAll("[data-setup-access] [aria-checked='true']")).toHaveLength(20);
  expect(card.querySelector("[aria-label='Add a tool']")).toBeNull();
  expect(card.querySelector("[data-setup-tools-full]")?.textContent).toBe(
    "Up to 20 tools. Turn one off to add another.",
  );
  const github = card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!;
  expect(github.getAttribute("aria-checked")).toBe("false");
  expect(github.hasAttribute("disabled")).toBe(true);
});

test("PR reviewer's own events are picked up front; where events don't run, Event says why", async () => {
  const client = fakeAgentsClient([], { templates: [reviewer] });
  const starts: { metadata: { agentSetup: { choice: unknown } }; text: string }[] = [];
  const page = (events: boolean) => (
    <AgentsTestHost
      context={setupContext(client, {
        ...(events ? { clientConfig: { eventTriggers: { enabled: true } } } : {}),
        githubStatus: { status: "bound" },
      })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="pr-reviewer"
        startChat={async (start) => {
          starts.push(start as never);
          return true;
        }}
      />
    </AgentsTestHost>
  );
  let container = await render(page(true));
  let card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  // It starts on a pull request opening, said in one sentence, with GitHub on.
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).toBe(
    "When a pull request opens",
  );
  expect(card.querySelector("[data-setup-tool='github.com']")?.getAttribute("aria-checked")).toBe(
    "true",
  );
  // Change lists its own events, then any other.
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  const options = [...card.querySelectorAll<HTMLElement>("[data-setup-events] [role='radio']")];
  expect(options).toHaveLength(3);
  expect(options[0]!.textContent).toBe("When a pull request opens");
  expect(options[1]!.textContent).toBe("Review when mentioned on a PR");
  expect(options[2]!.textContent).toContain("Another event");
  expect(options[0]!.getAttribute("aria-checked")).toBe("true");
  await act(async () => options[1]!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  expect(starts[0]!.metadata.agentSetup.choice).toMatchObject({
    when: { kind: "event", key: "template:1" },
    tools: ["github.com"],
  });
  expect(starts[0]!.text.startsWith("Review when mentioned on a PR.")).toBe(true);
  await unmount();
  // Where events don't run, it doesn't quietly become "when asked": Event
  // can't be picked and the card says why.
  container = await render(page(false));
  card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).not.toMatch(
    /pull request/iu,
  );
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  const event = [...card.querySelectorAll<HTMLElement>("[data-setup-when] [role='radio']")][0]!;
  expect(event.getAttribute("aria-disabled")).toBe("true");
  expect(card.querySelector("[data-setup-events]")).toBeNull();
  expect(card.querySelector("[data-setup-events-off]")?.textContent).toBe(
    "Events aren't on for this server, so it can't start when a pull request opens. Whoever runs it can turn them on.",
  );
});

test("a job's clouds show the workspace's default identity once, or where to add one", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] }) as ReturnType<
    typeof fakeAgentsClient
  > & { listAgentCloudIdentities: () => Promise<unknown[]> };
  let identities: unknown[] = [
    { id: "aws-1", cloud: "aws", name: "prod-readonly", default: true, enabled: true },
    { id: "gcp-1", cloud: "gcp", name: "paused-one", default: true, enabled: false },
  ];
  client.listAgentCloudIdentities = async () => identities;
  const page = (admin: boolean) => (
    <AgentsTestHost
      context={setupContext(client, {
        accessContext: {
          subjectId: "user-me",
          subjectLabel: "Maja",
          workspaceGrants: [
            {
              workspaceId: WORKSPACE_ID,
              subjectId: "user-me",
              permissions: [
                "sessions:read",
                "sessions:create",
                ...(admin ? ["workspace:admin"] : []),
              ],
            },
          ],
          accountGrants: [],
        },
        workspaces: [{ id: WORKSPACE_ID, accountId: "acct", kind: "shared", name: "Team" }],
      })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async () => true}
      />
    </AgentsTestHost>
  );
  let container = await render(page(false));
  // Only the cloud whose default identity is on, once, said as inherited:
  // a quiet line, not a choice, with no switch and no "Connected".
  const clouds = [...container.querySelectorAll<HTMLElement>("[data-setup-cloud]")];
  expect(clouds.map((entry) => entry.dataset.setupCloud)).toEqual(["aws"]);
  expect(clouds[0]!.textContent).toContain(
    "AWS through the workspace's default identity, prod-readonly",
  );
  // Its own mark, in the same 24px tile as the tool rows.
  const tile = (line: Element | null) => line?.querySelector("[data-slot='logo-tile']");
  expect(tile(clouds[0]!)?.getAttribute("data-size")).toBe("sm");
  expect(tile(clouds[0]!)?.querySelector("svg")).not.toBeNull();
  expect(clouds[0]!.querySelector("[data-setup-cloud-generic]")).toBeNull();
  expect(clouds[0]!.querySelector("[role='switch']")).toBeNull();
  for (const row of container.querySelectorAll("[data-setup-cloud-row]")) {
    expect(row.textContent).not.toContain("Connected");
  }
  // Someone who can't add one isn't sent to Settings for the others.
  expect(container.querySelector("[data-setup-cloud-missing]")).toBeNull();
  await unmount();
  // An admin is shown where to add the others.
  container = await render(page(true));
  expect(container.querySelector("[data-setup-cloud-missing]")?.textContent).toContain(
    "No Google Cloud or Azure identity yet. Add one in Settings.",
  );
  // Tools, clouds and Slack are peers in one list, split by its one hairline:
  // no separate block for the clouds and no section rule above Slack.
  const access = container.querySelector<HTMLElement>("[data-setup-access]")!;
  expect(access.querySelectorAll("[data-slot='row-list']")).toHaveLength(1);
  const list = access.querySelector<HTMLElement>("ul[aria-label='What it has access to']")!;
  const peers = [...list.children].filter((row) => !row.className.includes("before:hidden"));
  expect(peers.filter((row) => row.hasAttribute("data-setup-cloud-row"))).toHaveLength(2);
  expect(peers.at(-1)!.querySelector("[data-setup-updates-switch]")).not.toBeNull();
  expect(
    [...list.children].every((row) => row.parentElement === list && row.tagName === "LI"),
  ).toBe(true);
  expect(container.querySelector("[data-setup-updates]")).toBeNull();
  // A line about several clouds shows a plain cloud, not one provider's mark.
  const several = container.querySelector("[data-setup-cloud-missing]");
  expect(tile(several)?.getAttribute("data-size")).toBe("sm");
  expect(tile(several)?.querySelector("[data-setup-cloud-generic]")).not.toBeNull();
  expect(container.querySelector("[data-setup-cloud-settings]")).not.toBeNull();
  await unmount();
  // A line about one cloud shows that cloud's mark.
  identities = [
    { id: "aws-1", cloud: "aws", name: "prod-readonly", default: true, enabled: true },
    { id: "gcp-1", cloud: "gcp", name: "analytics", default: true, enabled: true },
  ];
  container = await render(page(true));
  const one = container.querySelector("[data-setup-cloud-missing]");
  expect(one?.textContent).toContain("No Azure identity yet.");
  expect(tile(one)?.getAttribute("data-size")).toBe("sm");
  expect(tile(one)?.querySelector("svg")).not.toBeNull();
  expect(one?.querySelector("[data-setup-cloud-generic]")).toBeNull();
  await unmount();
  // With none on, nobody is told it's connected.
  identities = [];
  container = await render(page(false));
  expect(container.querySelector("[data-setup-cloud]")).toBeNull();
  expect(container.querySelector("[data-setup-cloud-missing]")?.textContent).toContain(
    "No AWS, Google Cloud or Azure identity yet. An admin adds one in Settings.",
  );
  expect(
    container.querySelector("[data-setup-cloud-missing] [data-setup-cloud-generic]"),
  ).not.toBeNull();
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

test("Also post to Slack shows its channel only while on, and needs one before Continue", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const starts: AgentSetupStart[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async (start) => {
          starts.push(start);
          return true;
        }}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const toggle = () => card.querySelector<HTMLElement>("[data-setup-updates-switch]")!;
  // On shows the channel; off folds it away and asks for nothing.
  await act(async () => toggle().click());
  expect(card.querySelector("[data-setup-updates-channel]")).not.toBeNull();
  await act(async () => toggle().click());
  expect(card.querySelector("[data-setup-updates-channel]")).toBeNull();
  expect(button(card, "Continue").disabled).toBe(false);
  await act(async () => toggle().click());
  expect(card.querySelector("[data-setup-updates-channel]")).not.toBeNull();
  expect(button(card, "Continue").disabled).toBe(true);
  expect(card.textContent).toContain("Name the Slack channel for updates.");
  await act(async () =>
    setInputValue(card.querySelector<HTMLInputElement>("[data-setup-updates-channel]")!, "ops"),
  );
  await act(async () => button(card, "Continue").click());
  await flush();
  expect(starts[0]?.text).toContain("Send updates to #ops in Slack.");
});

test("each editor closes again with Done, keeping what changed", async () => {
  const client = fakeAgentsClient([], { templates: [reviewer] });
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="pr-reviewer"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  // When should it run? Change, pick Schedule, Done: the sentence says so.
  const before = card.querySelector("[data-setup-when-summary]")?.textContent;
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  expect(card.querySelector("[data-setup-when-summary]")).toBeNull();
  await act(async () => button(card, "Schedule").click());
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Done: When should it run?']")!.click(),
  );
  expect(card.querySelector("[data-setup-when]")).toBeNull();
  const after = card.querySelector("[data-setup-when-summary]")?.textContent;
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  expect(card.querySelector("[aria-label='Change when it runs']")).not.toBeNull();
  // What should it post? The same: open, pick, Done.
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change what it posts']")!.click(),
  );
  await act(async () =>
    card.querySelectorAll<HTMLElement>("[data-setup-posts] [role='radio']")[2]!.click(),
  );
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Done: What should it post?']")!.click(),
  );
  expect(card.querySelector("[data-setup-posts] [data-setup-summary]")?.textContent).toBe(
    model.agentSetupPostsSentence("all"),
  );
});

// --- New session's suggestions -------------------------------------------------

test("New session suggests PR reviewer, Optimizer and Incident responder until each is added: 3, 2, 1, then 0", async () => {
  expect(featuredReadyMade(null)).toBeNull();
  expect(FEATURED_READY_MADE_AGENTS).toEqual(["pr-reviewer", "optimizer", "incident-responder"]);
  // In gallery order, with one that isn't featured.
  const client = fakeAgentsClient([], { templates: [triage, reviewer, incident, optimizer] });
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
  expect(keys()).toEqual(["pr-reviewer", "optimizer", "incident-responder"]);
  expect(
    container
      .querySelector("[data-new-session-agent-suggestions]")
      ?.getAttribute("data-new-session-agent-suggestions"),
  ).toBe("3");
  expect(container.querySelector("[data-ready-made-agent='pr-reviewer']")?.textContent).toContain(
    "Suggested: when a pull request opens",
  );
  const first = container.querySelector<HTMLAnchorElement>("[data-ready-made-agent='optimizer']")!;
  expect(first.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/agents/setup?template=optimizer`,
  );
  expect(first.textContent).toContain("Suggested: every Monday at 09:00");
  await act(async () => {
    await client.createAgentFromTemplate(WORKSPACE_ID, "pr-reviewer");
    await invalidateSharedQueries(client, ["agent-setup"]);
  });
  await flush();
  expect(keys()).toEqual(["optimizer", "incident-responder"]);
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

// --- New session's gate ------------------------------------------------------------

test("New session suggests agents only in Opengeni's own app, and its heading never jumps", async () => {
  const offers = await import("../src/app/components/agents/agent-setup-offers");
  const own = {
    starters: true,
    hostStarters: undefined,
    embedded: false,
    simplifiedInterface: false,
    canCreate: true,
  };
  expect(offers.newSessionSuggestsAgents(own)).toBe(true);
  // A host decides its suggestions: an empty list shows none.
  expect(offers.newSessionSuggestsAgents({ ...own, hostStarters: [] })).toBe(false);
  expect(offers.newSessionSuggestsAgents({ ...own, hostStarters: [{}] })).toBe(false);
  expect(offers.newSessionSuggestsAgents({ ...own, embedded: true })).toBe(false);
  expect(offers.newSessionSuggestsAgents({ ...own, canCreate: false })).toBe(false);
  // Held while unknown and while the cards load; never when none show.
  const hold = offers.newSessionHoldsHeading;
  expect(hold({ wanted: true, suggested: null, cardsLoaded: false })).toBe(true);
  expect(hold({ wanted: true, suggested: [{}], cardsLoaded: false })).toBe(true);
  expect(hold({ wanted: true, suggested: [{}], cardsLoaded: true })).toBe(false);
  expect(hold({ wanted: true, suggested: [], cardsLoaded: false })).toBe(false);
  expect(hold({ wanted: false, suggested: null, cardsLoaded: false })).toBe(false);
  // The held heading keeps its place, unseen.
  const { NewChatLayout } = await import("../src/app/components/new-chat-layout");
  const container = await render(
    <NewChatLayout holdHeading heading={<h1>What should we do?</h1>} composer={<textarea />} />,
  );
  const held = container.querySelector<HTMLElement>("[data-heading-held]")!;
  expect(held.className).toContain("invisible");
  expect(held.textContent).toContain("What should we do?");
  expect(container.querySelector("textarea")).not.toBeNull();
});

// --- The review in the setup chat ------------------------------------------------

const SESSION_ID = "55555555-5555-4555-8555-000000000001";

function setupSession(
  choice: unknown,
  patch: Record<string, unknown> = {},
  templateKey = "optimizer",
) {
  return {
    id: SESSION_ID,
    workspaceId: WORKSPACE_ID,
    status: "idle",
    metadata: { agentSetup: { v: 1, templateKey, choice } },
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
  updates: { channel: "#eng" },
  repositories: [],
  scope: null,
  approvals: [],
};

function setupError(status: number, code: string, message: string) {
  return new OpenGeniApiError(
    status,
    JSON.stringify({ error: { code: "conflict", message, details: { code } } }),
  );
}

function revisionConflict() {
  return setupError(409, "agent_setup_revision_conflict", "The setup changed.");
}

/**
 * The server's agent setup for one chat, as the API keeps it: a revision
 * that each save checks, one agent per chat (activating again returns it),
 * and its trigger, whose failure doesn't fail activation.
 */
function withSetupServer(
  client: ReturnType<typeof fakeAgentsClient>,
  choice: unknown,
  templateKey = "optimizer",
) {
  const state = {
    choice,
    revision: 1,
    agentId: "agent-of-setup",
    active: false,
    agentAdded: false,
    triggerAdded: false,
    triggerTaskId: null as string | null,
    /** The plan the setup chat saved; Turn on must name the same one. */
    plan: null as string | null,
    /** Turn on refused (the agent route's own error); the choice stays open. */
    refuse: null as null | ((request: { name?: string }) => Error | null),
    /** Its trigger is saved but the scheduler hasn't set it up yet (it retries). */
    triggerPending: false,
    /** The scheduler can't set up a new trigger yet: saved, still pending. */
    schedulerDown: false,
    /** The scheduler can never accept its schedule: saved, failed until changed. */
    triggerFailed: false,
    scheduleRefused: false,
  };
  const view = () => ({
    sessionId: SESSION_ID,
    templateKey,
    describe: null,
    choice: state.choice,
    revision: state.revision,
    agentId: state.agentId,
    active: state.active,
    agentAdded: state.agentAdded,
    triggerAdded: state.triggerAdded,
    triggerTaskId: state.triggerTaskId,
    triggerPending: state.triggerPending,
    triggerFailed: state.triggerFailed,
    plan: state.plan,
  });
  const fake = client as typeof client & Record<string, unknown>;
  fake.getAgentSetup = async (workspaceId: string, id: string) => {
    client.calls.push(["getAgentSetup", workspaceId, id]);
    return view();
  };
  fake.updateAgentSetup = async (
    workspaceId: string,
    id: string,
    request: { expectedRevision: number; choice?: unknown; plan?: string | null },
  ) => {
    client.calls.push(["updateAgentSetup", workspaceId, id, request]);
    if (state.active) throw setupError(409, "agent_setup_already_on", "It is on.");
    if (request.expectedRevision !== state.revision) throw revisionConflict();
    if (request.choice !== undefined) state.choice = request.choice;
    if (request.plan !== undefined) state.plan = request.plan || null;
    state.revision += 1;
    return view();
  };
  fake.activateAgentSetup = async (
    workspaceId: string,
    id: string,
    request: {
      expectedRevision: number;
      name?: string;
      plan?: string;
      trigger: Record<string, unknown> | null;
    },
  ) => {
    client.calls.push(["activateAgentSetup", workspaceId, id, request]);
    const refusal = state.refuse?.(request);
    if (refusal) throw refusal;
    if (state.active && !state.agentAdded) {
      throw setupError(409, "agent_setup_agent_removed", "Its agent was removed.");
    }
    const agentCreated = !state.agentAdded;
    if (agentCreated) {
      if (request.expectedRevision !== state.revision) throw revisionConflict();
      if ((request.plan ?? null) !== state.plan) throw revisionConflict();
      const added = (await client.createAgentFromTemplate(workspaceId, templateKey)) as {
        id: string;
      };
      state.agentId = added.id;
      state.agentAdded = true;
      state.active = true;
    }
    const agent = makeAgent({
      id: state.agentId as never,
      templateKey,
      // The ready-made name, or the one Turn on was given instead.
      name: request.name ?? (templateKey === "optimizer" ? "Optimizer" : "Incident responder"),
    });
    // At most one trigger per setup, whichever call brings it.
    let trigger: { id: string } | null = null;
    let triggerError: { message: string } | null = null;
    if (request.trigger && !state.triggerAdded) {
      try {
        trigger = (await client.createScheduledTask(workspaceId, request.trigger)) as {
          id: string;
        };
        state.triggerTaskId = trigger.id;
        state.triggerAdded = true;
        state.triggerPending = state.schedulerDown;
        state.triggerFailed = state.scheduleRefused;
      } catch (error) {
        // The server's error code, when it refused the trigger with one.
        const code = (error as { details?: { code?: string } }).details?.code;
        triggerError = { message: (error as Error).message, ...(code ? { code } : {}) } as never;
      }
    }
    return {
      setup: view(),
      agent,
      agentCreated,
      trigger,
      triggerCreated: trigger !== null,
      triggerError,
    };
  };
  return { state, view };
}

function slackItem(enabled: boolean) {
  return {
    id: "cap-slack",
    name: "Slack",
    kind: "mcp",
    source: "integration",
    enabled,
    providerDomain: "slack.com",
    connectionRef: { providerDomain: "slack.com" },
    tools: [{ kind: "mcp", id: "slack" }],
    metadata: {},
  };
}

// GitHub and Slack (for its updates) connected.
const GITHUB_ON = {
  githubStatus: { status: "bound" },
  workspaceCapabilityCatalog: [slackItem(true)],
};

test("the review waits for the chat's turn, then Turn on adds the agent and its one schedule", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const sent: string[] = [];
  const onSend = async (text: string) => {
    sent.push(text);
    return null;
  };
  const running = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
    "Connected",
  );
  // Slack updates show as their own row, with Slack's status.
  expect(panel.querySelector("[data-review-updates]")?.textContent).toContain("Updates to #eng");
  expect(panel.querySelector("[data-review-updates]")?.textContent).toContain("Connected");
  // Its guardrail on GitHub shows as an approval.
  expect(panel.querySelector("[data-review-rule]")?.textContent).toContain("Merge a pull request");
  // GitHub with no repository picked says so, rather than turning on silently.
  expect(panel.querySelector("[data-review-no-repositories]")?.textContent).toContain(
    "None picked yet.",
  );
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
  await act(async () => button(panel, "Turn on").click());
  await flush();
  const activations = client.calls.filter((call) => call[0] === "activateAgentSetup");
  expect(activations).toHaveLength(1);
  const request = activations[0]![3] as {
    expectedRevision: number;
    trigger: { agentConfig: { agentId: string }; schedule: { type: string } };
  };
  expect(request.expectedRevision).toBe(1);
  // The schedule names the chat's agent; the server adds the Slack line.
  expect(request.trigger.agentConfig.agentId).toBe("agent-of-setup");
  expect(request.trigger.schedule.type).toBe("calendar");
  expect(JSON.stringify(request.trigger)).not.toContain("in Slack");
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
  // It runs only when due: nothing was started now.
  expect(client.calls.some((call) => call[0] === "triggerScheduledTask")).toBe(false);
  expect(container.textContent).not.toMatch(/reports in its chat|first run/u);
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Optimizer is on.",
  );
  expect(sent).toEqual([]);
  expect(server.state.agentAdded).toBe(true);
  // Opened again (another tab or device), it shows the agent this chat added, on.
  await unmount();
  const again = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={onSend}
      />
    </AgentsTestHost>,
  );
  expect(again.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(again.querySelector("[data-agent-setup-done]")?.textContent).toContain("Optimizer is on.");
  expect(client.calls.filter((call) => call[0] === "createAgentFromTemplate")).toHaveLength(1);
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
});

test("turned on in another view while this one is open: coming back shows it on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-agent-setup-review]")).not.toBeNull();
  // The other view turns it on; no chat event says so.
  server.state.agentAdded = true;
  server.state.active = true;
  server.state.triggerAdded = true;
  server.state.triggerTaskId = "task-from-other-view";
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(container.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Optimizer is on.",
  );
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
});

test("a trigger that fails to save leaves the added agent, and says its trigger isn't on", async () => {
  const client = fakeAgentsClient([], {
    templates: [optimizer],
    createTaskError: new Error("Event triggers are not enabled on this deployment"),
  });
  withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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

test("an approval is kept on its own guardrail, on the server, with no reset to nothing", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const rule = container.querySelector<HTMLElement>(
    "[data-review-rule='github.com:merge_pull_request,pull_request_merge']",
  )!;
  expect(rule).not.toBeNull();
  // Only Allow, Ask first and Block: there's no default to go back to.
  const offered = await choose(rule, "Block", "Ask first");
  expect(offered).toHaveLength(3);
  expect(offered.join(" ")).not.toContain("Use default");
  expect(offered.join(" ")).not.toContain("Connection's approvals");
  const saved = client.calls.find((call) => call[0] === "updateAgentSetup")?.[3] as {
    expectedRevision: number;
    choice: { approvals: unknown[] };
  };
  expect(saved.expectedRevision).toBe(1);
  expect(saved.choice.approvals).toEqual([
    { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
    { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
  ]);
  expect(server.state.revision).toBe(2);
  // Back to its own approval, the rules go.
  const after = container.querySelector<HTMLElement>("[data-review-rule]")!;
  await choose(after, "Ask first", "Block");
  expect((server.state.choice as { approvals: unknown[] }).approvals).toEqual([]);
});

test("a change from another view wins: a stale save shows the latest instead", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  // Another device makes it manual meanwhile.
  server.state.choice = { ...WEEKLY, when: { kind: "manual" } };
  server.state.revision = 5;
  const rule = container.querySelector<HTMLElement>("[data-review-rule]")!;
  await choose(rule, "Block", "Allow");
  expect(container.querySelector("[data-review-when]")?.textContent).toBe("Only when you ask");
  expect(server.state.revision).toBe(5);
});

test("Change reopens setup with the choices kept, saves them, then tells the chat", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
  expect(card.querySelector("[data-setup-when-summary]")?.textContent).toMatch(
    /^Every Monday at 09:00, /u,
  );
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  expect(
    card.querySelector("[data-setup-when] [role='radio'][aria-checked='true']")?.textContent,
  ).toBe("Schedule");
  expect(
    card.querySelector<HTMLElement>("[data-setup-tool='github.com']")?.getAttribute("aria-checked"),
  ).toBe("true");
  expect(card.querySelector("[data-setup-updates-switch]")?.getAttribute("aria-checked")).toBe(
    "true",
  );
  expect(card.querySelector<HTMLInputElement>("[data-setup-updates-channel]")?.value).toBe("#eng");
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  expect((server.state.choice as { tools: string[] }).tools).toEqual([]);
  expect((server.state.choice as { updates: unknown }).updates).toEqual({ channel: "#eng" });
  expect(sent).toEqual([
    "Changed: Every Monday at 09:00. No tools: I'll share what to look at here. Send updates to #eng in Slack.",
  ]);
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-review-no-tools]")).toBeNull();
  // Without GitHub, its GitHub guardrail doesn't apply.
  expect(panel.querySelector("[data-review-rule]")).toBeNull();
});

test("a missing connection shows its Connect card; Continue without drops it from the choice", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        githubStatus: { status: "bound" },
        workspaceCapabilityCatalog: [slackItem(false)],
      })}
    >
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
  // GitHub is connected; Slack, for its updates, isn't: only Slack is asked for.
  const connect = container.querySelector<HTMLElement>("[data-agent-setup-connect]")!;
  expect(connect.dataset.agentSetupConnect).toBe("1");
  expect(container.querySelector("[data-agent-setup-review]")).toBeNull();
  await act(async () => button(connect, "Continue without Slack").click());
  await flush();
  expect(sent).toEqual(["Continue without Slack."]);
  expect((server.state.choice as { updates: unknown }).updates).toBeNull();
  // With nothing missing, the review shows, without Slack updates.
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-review-updates]")).toBeNull();
});

test("Continue without access its plan counted on clears the plan and asks the chat for one that fits", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.plan = "Post the weekly summary to #eng.";
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        githubStatus: { status: "bound" },
        workspaceCapabilityCatalog: [slackItem(false)],
      })}
    >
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
  const connect = container.querySelector<HTMLElement>("[data-agent-setup-connect]")!;
  await act(async () => button(connect, "Continue without Slack").click());
  await flush();
  expect(sent).toEqual([
    "Continue without Slack. Approvals: Merge a pull request: Block. Update its plan to fit.",
  ]);
  expect(server.state.plan).toBeNull();
  expect((server.state.choice as { updates: unknown }).updates).toBeNull();
});

test("Continue without clears a plan the chat saved a moment before, and saves before telling the chat", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const order: string[] = [];
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        githubStatus: { status: "bound" },
        workspaceCapabilityCatalog: [slackItem(false)],
      })}
    >
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async (text) => {
          order.push(`send:${server.state.plan === null ? "no plan" : "plan"}`);
          sent.push(text);
          return null;
        }}
      />
    </AgentsTestHost>,
  );
  // No plan shows; the chat saves one that counts on Slack just before the click.
  server.state.plan = "Post the weekly summary to #eng.";
  server.state.revision += 1;
  const connect = container.querySelector<HTMLElement>("[data-agent-setup-connect]")!;
  await act(async () => button(connect, "Continue without Slack").click());
  await flush();
  await flush();
  expect(server.state.plan).toBeNull();
  expect((server.state.choice as { updates: unknown }).updates).toBeNull();
  // The chat hears of it after the save, and is asked for a plan that fits.
  expect(order).toEqual(["send:no plan"]);
  expect(sent).toEqual([
    "Continue without Slack. Approvals: Merge a pull request: Block. Update its plan to fit.",
  ]);
});

const ANOTHER_EVENT = {
  when: { kind: "event", key: "other" },
  tools: [],
  updates: null,
  repositories: [],
  scope: null,
  approvals: [],
};

test("an event's trigger is set up first: closing adds nothing, and its Turn on adds both once", async () => {
  const client = fakeAgentsClient([], { templates: [incident] });
  const server = withSetupServer(client, ANOTHER_EVENT, "incident-responder");
  const context = setupContext(client, { clientConfig: { eventTriggers: { enabled: true } } });
  const container = await render(
    <AgentsTestHost context={context}>
      <AgentSetupReview
        session={setupSession(ANOTHER_EVENT, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-review-when]")?.textContent).toBe("On another event");
  expect(panel.textContent).toContain("You pick its source, event and filters in the next step.");
  // One action: no Turn on before the event is set up.
  expect(panel.querySelector("[data-turn-on]")?.textContent).toBe("Set up its trigger");
  await act(async () => button(panel, "Set up its trigger").click());
  await flush();
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  expect(dialog).not.toBeNull();
  // Nothing is added to open it.
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
  expect(server.state.agentAdded).toBe(false);
  // The setup's trigger saves through the setup: no way around it from here.
  expect(dialog.querySelector("[data-agent-trigger-full-form]")).toBeNull();
  await act(async () => button(dialog, "Cancel").click());
  await flush();
  // Closed: nothing added, and the review is back with its choices.
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
  expect(container.querySelector("[data-agent-setup-review]")).not.toBeNull();
  expect(container.querySelector("[data-agent-setup-done]")).toBeNull();
  expect(container.querySelector("[data-review-when]")?.textContent).toBe("On another event");
  // Its trigger added (from any view), then removed: opening it again adds no second one.
  await unmount();
  server.state.active = true;
  server.state.agentAdded = true;
  server.state.triggerAdded = true;
  server.state.triggerTaskId = null;
  const again = await render(
    <AgentsTestHost context={context}>
      <AgentSetupReview
        session={setupSession(ANOTHER_EVENT, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  expect(again.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(again.querySelector("[data-agent-setup-done]")).not.toBeNull();
});

const GITHUB_SOURCE = { id: "source-gh", name: "Acme GitHub", kind: "github", status: "active" };
const ON_PULL_REQUESTS = {
  ...ANOTHER_EVENT,
  when: { kind: "event", key: "template:0" },
  tools: ["github.com"],
};

/** A PR reviewer's setup starting on its pull request event, its source in place. */
async function eventReview(patch: { plan?: string | null; createTaskError?: unknown } = {}) {
  const client = fakeAgentsClient([], {
    templates: [reviewer],
    eventSources: [GITHUB_SOURCE],
    ...(patch.createTaskError ? { createTaskError: patch.createTaskError } : {}),
  });
  const server = withSetupServer(client, ON_PULL_REQUESTS, "pr-reviewer");
  server.state.plan = patch.plan ?? null;
  const context = setupContext(client, {
    ...GITHUB_ON,
    clientConfig: { eventTriggers: { enabled: true } },
  });
  const container = await render(
    <AgentsTestHost context={context}>
      <AgentSetupReview
        session={setupSession(ON_PULL_REQUESTS, {}, "pr-reviewer")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Set up its trigger").click());
  await flush();
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  const activations = () =>
    client.calls
      .filter((call) => call[0] === "activateAgentSetup")
      .map((call) => call[3] as { expectedRevision: number; plan?: string; trigger: unknown });
  return { client, server, container, dialog, activations };
}

test("the trigger step's Turn on adds the agent and its trigger together, once, with the plan shown", async () => {
  const { server, container, dialog, activations } = await eventReview({
    plan: "Flag missing tests",
  });
  expect(button(dialog, "Turn on")).toBeTruthy();
  expect(activations()).toHaveLength(0);
  // Two presses before it renders still turn it on once.
  await act(async () => {
    button(dialog, "Turn on").click();
    button(dialog, "Turn on").click();
  });
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect(activations()[0]).toMatchObject({ expectedRevision: 1, plan: "Flag missing tests" });
  expect(activations()[0]!.trigger).toMatchObject({
    events: { triggers: [expect.objectContaining({ sourceId: "source-gh" })] },
  });
  expect(server.state.agentAdded).toBe(true);
  expect(server.state.triggerAdded).toBe(true);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain("is on.");
});

test("a Turn on refused in the trigger step adds nothing and goes back to the review, which shows why", async () => {
  const { server, container, dialog, activations } = await eventReview({
    plan: "Flag missing tests",
  });
  // The chat saves another plan while the trigger is being set up.
  server.state.plan = "Flag missing tests\nList risky migrations";
  server.state.revision = 2;
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect(server.state.agentAdded).toBe(false);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(container.querySelector("[data-review-plan]")?.textContent).toBe(
    "Its planFlag missing tests\nList risky migrations",
  );
  expect(container.querySelector("[data-turn-on]")?.textContent).toBe("Set up its trigger");
});

test("a trigger that fails after the agent is added says so, and closing offers Add its trigger", async () => {
  const { server, container, dialog, activations } = await eventReview({
    createTaskError: new Error("The source is paused."),
  });
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect(server.state.agentAdded).toBe(true);
  expect(server.state.triggerAdded).toBe(false);
  // Said in the dialog, which stays open to try again.
  expect(dialog.textContent).toContain("is added, but its trigger isn't on.");
  await act(async () => button(dialog, "Cancel").click());
  await flush();
  const done = container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done.textContent).toContain("Its trigger isn't on yet.");
  expect(button(done, "Add its trigger")).toBeTruthy();
});

test("a first alert's webhook is created in the trigger step, only on its own press, and Turn on adds the rest", async () => {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const options: { templates: unknown[]; createSourceError?: unknown } = {
    templates: [incident],
    createSourceError: new Error("You can't add sources here."),
  };
  const client = fakeAgentsClient([], options as never);
  const server = withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const count = (name: string) => client.calls.filter((call) => call[0] === name).length;
  const open = async () => {
    const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
    await act(async () => button(panel, "Set up its trigger").click());
    await flush();
    return document.querySelector<HTMLElement>("[role='dialog']")!;
  };
  let dialog = await open();
  // Opening it creates nothing, says what Create webhook does, and never leaves the chat.
  expect(dialog.querySelector("[data-agent-trigger-setup]")?.textContent).toBe(
    "Opengeni adds a webhook to this workspace and shows its URL. It stays there even if you don't turn this on.",
  );
  expect(button(dialog, "Create webhook")).toBeTruthy();
  expect(count("createEventSource")).toBe(0);
  // Closed: nothing is created or added.
  await act(async () => button(dialog, "Cancel").click());
  await flush();
  expect(count("createEventSource")).toBe(0);
  expect(count("activateAgentSetup")).toBe(0);
  expect(container.querySelector("[data-agent-setup-done]")).toBeNull();
  // A refused webhook says why and adds nothing; the next press tries again.
  dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  expect(dialog.textContent).toContain("You can't add sources here.");
  expect(dialog.querySelector("[data-agent-trigger-webhook]")).toBeNull();
  expect(count("activateAgentSetup")).toBe(0);
  delete options.createSourceError;
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(count("createEventSource")).toBe(2);
  // Its URL and secret show; the agent still isn't added.
  const shown = dialog.querySelector<HTMLElement>("[data-agent-trigger-webhook]")!;
  const values = [...shown.querySelectorAll("input")].map((input) => input.value).join(" ");
  expect(values).toContain("https://hooks.example.com/");
  expect(values).toContain("whsec_test");
  expect(count("activateAgentSetup")).toBe(0);
  expect(server.state.agentAdded).toBe(false);
  // Turn on adds the agent and the trigger listening to that webhook, once.
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  const sourceId = values.match(/hooks\.example\.com\/([0-9a-f-]+)/)![1];
  const activations = client.calls.filter((call) => call[0] === "activateAgentSetup");
  expect(activations).toHaveLength(1);
  expect((activations[0]![3] as { trigger: unknown }).trigger).toMatchObject({
    events: { triggers: [expect.objectContaining({ sourceId })] },
  });
  expect(server.state.agentAdded).toBe(true);
  expect(server.state.triggerAdded).toBe(true);
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain("is on.");
});

/** A first alert's setup chat, with the trigger step's opening helper. */
async function renderFirstAlert() {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const client = fakeAgentsClient([], { templates: [incident] });
  const server = withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const count = (name: string) => client.calls.filter((call) => call[0] === name).length;
  const open = async () => {
    const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
    await act(async () => button(panel, "Set up its trigger").click());
    await flush();
    await flush();
    return document.querySelector<HTMLElement>("[role='dialog']")!;
  };
  const webhookUrl = (dialog: HTMLElement) =>
    [...(dialog.querySelector("[data-agent-trigger-webhook]")?.querySelectorAll("input") ?? [])]
      .map((input) => input.value)
      .find((value) => value.startsWith("https://"));
  return { client, server, container, count, open, webhookUrl };
}

test("a webhook created before a cancel is used again, not created twice", async () => {
  const { server, count, open, webhookUrl } = await renderFirstAlert();
  let dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(count("createEventSource")).toBe(1);
  const url = webhookUrl(dialog);
  await act(async () => button(dialog, "Cancel").click());
  await flush();
  expect(count("activateAgentSetup")).toBe(0);
  // Opened again: the webhook it made is chosen, with its URL (its secret
  // was shown once), so it goes straight to Turn on.
  dialog = await open();
  expect(
    [...dialog.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Create webhook"),
  ).toBe(false);
  expect(webhookUrl(dialog)).toBe(url);
  expect(dialog.textContent).not.toContain("Signing secret");
  expect(dialog.querySelector("[data-agent-trigger-webhook]")?.textContent).not.toContain("whsec_");
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(count("createEventSource")).toBe(1);
  expect(count("activateAgentSetup")).toBe(1);
  expect(server.state.triggerAdded).toBe(true);
});

test("Create webhook doesn't use a turned-off one another tab made: it creates a working one", async () => {
  const { client, count, open, webhookUrl } = await renderFirstAlert();
  const dialog = await open();
  // Another tab creates a webhook, then turns it off.
  const other = (await client.createEventSource(WORKSPACE_ID, {
    kind: "webhook",
    name: "",
  })) as { source: { id: string; status: string; webhookUrl: string } };
  other.source.status = "disabled";
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  // A new, working webhook: its own URL and its secret, shown once.
  expect(count("createEventSource")).toBe(2);
  expect(webhookUrl(dialog)).not.toBe(other.source.webhookUrl);
  expect(dialog.textContent).toContain("Signing secret");
});

test("a plan changed before Turn on keeps the trigger step's picks for the plan now shown", async () => {
  const { client, server, container, count, open, webhookUrl } = await renderFirstAlert();
  let dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  const url = webhookUrl(dialog);
  expect(url).toContain("https://hooks.example.com/");
  // The chat saved a plan meanwhile: Turn on is refused and nothing is added.
  server.state.plan = "Check the failing service's logs first.";
  server.state.revision += 1;
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(server.state.agentAdded).toBe(false);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  // The review shows the new plan before anything is turned on.
  expect(container.querySelector("[data-review-plan]")?.textContent).toContain(
    "Check the failing service's logs first.",
  );
  // Opened again: the same webhook and picks, now approving the plan shown.
  dialog = await open();
  expect(webhookUrl(dialog)).toBe(url);
  // Its signing secret was shown once, before; it isn't shown again.
  expect(dialog.textContent).not.toContain("Signing secret");
  expect(dialog.textContent).not.toContain("isn't on yet");
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  const activations = client.calls.filter((call) => call[0] === "activateAgentSetup");
  expect(activations).toHaveLength(2);
  expect(activations[1]![3]).toMatchObject({ plan: "Check the failing service's logs first." });
  expect(count("createEventSource")).toBe(1);
  expect(server.state.agentAdded).toBe(true);
  expect(server.state.triggerAdded).toBe(true);
});

test("a choice changed after a refused Turn on starts the trigger step again", async () => {
  const { server, count, open, webhookUrl } = await renderFirstAlert();
  let dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  const url = webhookUrl(dialog);
  // Another view changed its choice (no GitHub now): refused, and the picks aren't kept.
  server.state.choice = { ...(server.state.choice as object), tools: [] };
  server.state.revision += 1;
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(server.state.agentAdded).toBe(false);
  dialog = await open();
  // A fresh step: its webhook is read again from the workspace (its URL, not
  // its secret), and nothing is created twice.
  expect(webhookUrl(dialog)).toBe(url);
  expect(dialog.textContent).not.toContain("Signing secret");
  expect(count("createEventSource")).toBe(1);
});

test("a trigger step names the revision it opened at, so a choice changed in another view isn't paired with its picks", async () => {
  const { client, server, count, open } = await renderFirstAlert();
  const opened = server.state.revision;
  const dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  // Another tab switches it to a schedule, plan unchanged; this view reads that on focus.
  server.state.choice = {
    ...(server.state.choice as object),
    when: WEEKLY.when,
  };
  server.state.revision += 1;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  await flush();
  // The step is still open with its picks; its Turn on names the revision it opened at.
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  const activations = client.calls.filter((entry) => entry[0] === "activateAgentSetup");
  expect(activations).toHaveLength(1);
  expect((activations[0]![3] as { expectedRevision: number }).expectedRevision).toBe(opened);
  // Refused: nothing is added, and the step closes for the updated review.
  expect(server.state.agentAdded).toBe(false);
  expect(server.state.triggerAdded).toBe(false);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(count("createEventSource")).toBe(1);
});

test("Create webhook uses one another tab made since the step opened, without its secret", async () => {
  const { client, server, count, open, webhookUrl } = await renderFirstAlert();
  const dialog = await open();
  expect(button(dialog, "Create webhook")).toBeTruthy();
  // Another tab creates the webhook first.
  const other = (await client.createEventSource(WORKSPACE_ID, {
    kind: "webhook",
    name: "",
  })) as { source: { id: string; webhookUrl: string } };
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(count("createEventSource")).toBe(1);
  expect(webhookUrl(dialog)).toBe(other.source.webhookUrl);
  expect(dialog.textContent).not.toContain("Signing secret");
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  const activation = client.calls.find((call) => call[0] === "activateAgentSetup")!;
  expect((activation[3] as { trigger: unknown }).trigger).toMatchObject({
    events: { triggers: [expect.objectContaining({ sourceId: other.source.id })] },
  });
  expect(server.state.triggerAdded).toBe(true);
});

test("Create webhook names the setup, so two tabs pressing it together make one webhook", async () => {
  const { client, count, open, webhookUrl } = await renderFirstAlert();
  // Both tabs read the sources before either made one.
  client.listEventSources = async () => [];
  const dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  const request = client.calls.find((call) => call[0] === "createEventSource")![2] as {
    idempotencyKey?: string;
  };
  expect(request.idempotencyKey).toMatch(new RegExp(`^agent-setup:${SESSION_ID}:`));
  expect(dialog.textContent).toContain("Signing secret");
  expect(dialog.querySelector("[data-agent-trigger-webhook-page]")).toBeNull();
  // The other tab, with the same key, gets that webhook back, without its secret.
  const other = (await client.createEventSource(WORKSPACE_ID, request)) as {
    source: { webhookUrl: string };
    signingSecret?: string;
  };
  expect(webhookUrl(dialog)).toBe(other.source.webhookUrl);
  expect(other.signingSecret).toBeUndefined();
  expect(count("createEventSource")).toBe(2);
});

test("an older server that refuses the key still makes the webhook, once, without it", async () => {
  const { client, count, open, webhookUrl } = await renderFirstAlert();
  const create = client.createEventSource.bind(client);
  client.createEventSource = async (ws, request) => {
    if ((request as { idempotencyKey?: string }).idempotencyKey) {
      client.calls.push(["createEventSource", ws, request]);
      throw Object.assign(new Error("Unrecognized key(s) in object: 'idempotencyKey'"), {
        status: 400,
        body: '{"error":"Unrecognized key(s) in object: \'idempotencyKey\'"}',
      });
    }
    return create(ws, request);
  };
  const dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  const requests = client.calls
    .filter((call) => call[0] === "createEventSource")
    .map((call) => call[2] as { idempotencyKey?: string });
  expect(count("createEventSource")).toBe(2);
  expect(requests[1]!.idempotencyKey).toBeUndefined();
  expect(webhookUrl(dialog)).toStartWith("https://hooks.example.com/");
  expect(dialog.textContent).toContain("Signing secret");
});

test("a keyed Create webhook whose key made one from another request says to reload", async () => {
  const { client, open } = await renderFirstAlert();
  client.createEventSource = async () => {
    throw Object.assign(new Error("Opengeni API 409"), { status: 409, body: "{}" });
  };
  const dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(dialog.textContent).toContain(
    "This webhook was already added in another view. Reload to use it.",
  );
  expect(dialog.querySelector("[data-agent-trigger-webhook]")).toBeNull();
});

test("a keyed Create webhook that gets another tab's webhook shows its URL, not a secret", async () => {
  const { client, open, webhookUrl } = await renderFirstAlert();
  client.listEventSources = async () => [];
  // The other tab pressed it first, with this setup's key.
  let key = "";
  let firstUrl = "";
  const create = client.createEventSource.bind(client);
  (client as { createEventSource: typeof create }).createEventSource = async (ws, request) => {
    key = String((request as { idempotencyKey?: string }).idempotencyKey ?? "");
    (client as { createEventSource: typeof create }).createEventSource = create;
    const first = (await create(ws, request)) as { source: { webhookUrl: string } };
    firstUrl = first.source.webhookUrl;
    return create(ws, request);
  };
  const dialog = await open();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(key).toMatch(new RegExp(`^agent-setup:${SESSION_ID}:`));
  expect(webhookUrl(dialog)).toBe(firstUrl);
  expect(dialog.textContent).not.toContain("Signing secret");
  // Its secret was never shown here: its page, in a new tab, can rotate it.
  const page = dialog.querySelector<HTMLAnchorElement>("[data-agent-trigger-webhook-page]")!;
  expect(page.getAttribute("href")).toMatch(
    new RegExp(`^/workspaces/${WORKSPACE_ID}/automations/sources/[^/]+$`),
  );
  expect(page.target).toBe("_blank");
});

test("an alert setup with a webhook already in the workspace shows its URL before Turn on", async () => {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const client = fakeAgentsClient([], {
    templates: [incident],
    eventSources: [
      {
        id: "source-hook",
        name: "Alerts",
        kind: "webhook",
        status: "active",
        webhookUrl: "https://hooks.example.com/source-hook",
      },
    ],
  } as never);
  withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Set up its trigger").click());
  await flush();
  await flush();
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  const shown = dialog.querySelector<HTMLElement>("[data-agent-trigger-webhook]")!;
  expect([...shown.querySelectorAll("input")].map((input) => input.value)).toEqual([
    "https://hooks.example.com/source-hook",
  ]);
  expect(dialog.textContent).not.toContain("Signing secret");
  // The source it listens to is named before Turn on.
  expect(dialog.textContent).toContain("Alerts");
  expect(button(dialog, "Turn on")).toBeTruthy();
  expect(client.calls.filter((call) => call[0] === "createEventSource")).toHaveLength(0);
});

async function openAlertWith(sources: Record<string, unknown>[]) {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const client = fakeAgentsClient([], { templates: [incident], eventSources: sources } as never);
  withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Set up its trigger").click());
  await flush();
  await flush();
  return { client, dialog: document.querySelector<HTMLElement>("[role='dialog']")! };
}

test("a webhook turned off before the step opens counts as none: Create webhook, not an empty picker", async () => {
  const { client, dialog } = await openAlertWith([
    {
      id: "source-off",
      name: "Old alerts",
      kind: "webhook",
      adapter: "standard",
      status: "disabled",
      webhookUrl: "https://hooks.example.com/source-off",
    },
  ]);
  expect(button(dialog, "Create webhook")).toBeTruthy();
  expect(dialog.textContent).not.toContain("Old alerts");
  expect(dialog.querySelector("[data-agent-trigger-webhook]")).toBeNull();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  await flush();
  expect(client.calls.filter((call) => call[0] === "createEventSource")).toHaveLength(1);
  expect(button(dialog, "Turn on")).toBeTruthy();
});

test("a shared webhook its viewer may only use names who has its secret, with no rotate link", async () => {
  const hook = {
    id: "source-shared",
    name: "Alerts",
    kind: "webhook",
    adapter: "standard",
    status: "active",
    webhookUrl: "https://hooks.example.com/source-shared",
  };
  const shared = await openAlertWith([{ ...hook, viewerAccess: "use" }]);
  expect(shared.dialog.querySelector("[data-agent-trigger-webhook-page]")).toBeNull();
  expect(shared.dialog.textContent).toContain("Its owner or a workspace admin has its secret.");
  await unmount();
  // One they may change links to its page, where they can rotate it.
  const own = await openAlertWith([{ ...hook, viewerAccess: "manage" }]);
  expect(own.dialog.querySelector("[data-agent-trigger-webhook-page]")).not.toBeNull();
  expect(own.dialog.textContent).not.toContain("Its owner or a workspace admin");
});

test("a setup's trigger step offers no Chat choice, says each run starts a new chat, and keeps its Note", async () => {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const client = fakeAgentsClient([], {
    templates: [incident],
    eventSources: [
      {
        id: "source-hook",
        name: "Alerts",
        kind: "webhook",
        status: "active",
        webhookUrl: "https://hooks.example.com/source-hook",
      },
    ],
  } as never);
  const server = withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Set up its trigger").click());
  await flush();
  await flush();
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  // The server saves a setup's trigger as a new chat each run: no choice that wouldn't hold.
  expect(dialog.textContent).toContain("Each run starts a new chat with Incident responder");
  expect(
    [...dialog.querySelectorAll("label")].some((label) => label.textContent?.trim() === "Chat"),
  ).toBe(false);
  expect(dialog.textContent).not.toContain("New chat each run");
  const note = dialog.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setValue.call(note, "Start with the payments service.");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  const activation = client.calls.find((call) => call[0] === "activateAgentSetup")!;
  const trigger = (activation[3] as { trigger: Record<string, unknown> }).trigger;
  expect(trigger.runMode).toBe("new_session_per_run");
  expect(trigger.targetSessionId).toBeUndefined();
  expect(JSON.stringify(trigger.agentConfig)).toContain("Start with the payments service.");
  expect(server.state.triggerAdded).toBe(true);
  // Done: one short Open, named in full for assistive tech.
  const open = container.querySelector<HTMLElement>("[data-agent-setup-open]")!;
  expect(open.textContent).toBe("Open");
  expect(open.getAttribute("aria-label")).toBe("Open Incident responder");
});

test("someone else's setup chat shows no review", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  withSetupServer(client, WEEKLY);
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
  expect(client.calls.some((call) => call[0] === "getAgentSetup")).toBe(false);
});

test("events offer the job's own (else the common ones) and any other event", () => {
  const events = model.agentSetupEvents(incident as never);
  expect(events[0]!.key).toBe("template:0");
  expect(events.at(-1)).toEqual({ key: "other", name: "Another event", suggestion: null });
  // Its own events cover it: no common ones, such as a pull request opening, for an incident.
  expect(events.some((event) => event.key.startsWith("common:"))).toBe(false);
  // PR reviewer's own "when mentioned" isn't repeated by the common one.
  const reviews = model.agentSetupEvents(reviewer as never);
  expect(reviews.map((event) => event.name)).toEqual([
    "When a pull request opens",
    "Review when mentioned on a PR",
    "Another event",
  ]);
  // A job with no event of its own is offered the common ones.
  const common = model.agentSetupEvents(optimizer as never);
  expect(common.some((event) => event.key.startsWith("common:"))).toBe(true);
  expect(new Set(common.map((event) => event.name.toLowerCase())).size).toBe(common.length);
  expect(model.agentSetupWhenSentence({ kind: "event", key: "other" }, events)).toBe(
    "On another event",
  );
  // Where events don't run, a job that starts on one starts when asked.
  const choice = model.initialAgentSetupChoice({
    template: incident as never,
    tools: TOOLS,
    timeZone: "UTC",
    eventsEnabled: false,
  });
  expect(choice.when.kind).not.toBe("event");
});

test("a Personal workspace isn't offered events from Slack channels", () => {
  const everywhere = model.agentSetupEvents(incident as never);
  expect(everywhere.some((event) => event.name === "When someone posts in a Slack channel")).toBe(
    true,
  );
  const personal = model.agentSetupEvents(incident as never, undefined, { slackChannels: false });
  expect(personal.some((event) => event.name === "When someone posts in a Slack channel")).toBe(
    false,
  );
  expect(
    personal.some((event) =>
      event.suggestion?.triggers.some((trigger) => trigger.source.kind === "slack"),
    ),
  ).toBe(false);
  // Its other event stays, and Another event is still there.
  expect(personal[0]!.name).toBe("When an alert arrives");
  expect(personal.at(-1)!.key).toBe("other");
});

test("a setup whose agent was removed after Turn on says so, and offers no second Turn on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.active = true;
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(container.querySelector("[data-agent-setup-removed]")?.textContent).toContain(
    "Optimizer was removed.",
  );
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
});

test("a change saved after another view turned it on is refused, and shows it on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const rule = container.querySelector<HTMLElement>("[data-review-rule]")!;
  // Another view turns it on; this one hasn't heard yet.
  server.state.agentAdded = true;
  server.state.active = true;
  await choose(rule, "Block", "Allow");
  await flush();
  expect(server.state.revision).toBe(1);
  expect(container.querySelector("[data-agent-setup-review]")).toBeNull();
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Optimizer is added.",
  );
});

test("a name taken in Slack asks for another name, and Turn on uses it", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.refuse = (request) =>
    request.name && request.name !== "Optimizer"
      ? null
      : setupError(409, "agent_slack_name_taken", "Another agent is already called Optimizer.");
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
  const field = panel.querySelector<HTMLElement>("[data-review-name]")!;
  expect(field.textContent).toContain("Another agent is already called Optimizer.");
  const input = field.querySelector<HTMLInputElement>("input")!;
  expect(input.value).toBe("Optimizer");
  expect(server.state.agentAdded).toBe(false);
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, "Cost optimizer");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(panel, "Turn on").click());
  await flush();
  const activations = client.calls.filter((call) => call[0] === "activateAgentSetup");
  expect(activations).toHaveLength(2);
  expect((activations[1]![3] as { name?: string }).name).toBe("Cost optimizer");
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Cost optimizer is on.",
  );
});

test("a Turn on the agent route refuses keeps the review open to change", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.refuse = () =>
    new OpenGeniApiError(
      422,
      JSON.stringify({ error: { code: "invalid", message: "That repository isn't connected." } }),
    );
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
  expect(container.querySelector("[data-agent-setup-review]")).not.toBeNull();
  expect(container.querySelector("[data-agent-setup-done]")).toBeNull();
  expect(container.querySelector("[data-review-name]")).toBeNull();
  expect(button(panel, "Turn on").disabled).toBe(false);
  expect(button(panel, "Change").disabled).toBe(false);
});

test("a trigger another view saved, still being set up, shows on with a note after a reload, read again until it is set up", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  Object.assign(server.state, {
    agentAdded: true,
    active: true,
    triggerAdded: true,
    triggerTaskId: "task-from-other-view",
    triggerPending: true,
  });
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  await flush();
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  // On, with a note: no retry and no manual add.
  expect(done().textContent).toContain("Optimizer is on.");
  expect(done().textContent).toContain(
    "Its schedule is still being set up; that's retried automatically.",
  );
  expect(done().textContent).not.toContain("Add its trigger");
  expect(done().textContent).not.toContain("Add it on its page");
  // The scheduler sets it up; the view reads it again by itself.
  server.state.triggerPending = false;
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 3_200));
  });
  await flush();
  expect(done().textContent).toContain("Optimizer is on.");
  expect(done().textContent).not.toContain("still being set up");
  expect(client.calls.some((call) => call[0] === "getAgentSetup")).toBe(true);
  expect(client.calls.some((call) => call[0] === "activateAgentSetup")).toBe(false);
  expect(client.calls.some((call) => call[0] === "createScheduledTask")).toBe(false);
  expect(client.calls.some((call) => call[0] === "triggerScheduledTask")).toBe(false);
});

test("a schedule refused as written isn't offered again unchanged: its page adds it", async () => {
  const client = fakeAgentsClient([], {
    templates: [optimizer],
    createTaskError: setupError(
      422,
      "validation_failed",
      "A monthly schedule can't be set up yet. Choose a weekly or daily one.",
    ),
  });
  const server = withSetupServer(client, WEEKLY);
  // Added already (a reload): Add its trigger is offered until it's refused as written.
  server.state.agentAdded = true;
  server.state.active = true;
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  await flush();
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  await act(async () => button(done(), "Add its trigger").click());
  await flush();
  expect(done().textContent).toContain("Its trigger isn't on yet. Add it on its page.");
  expect(done().textContent).not.toContain("Add its trigger");
  expect(client.calls.filter((call) => call[0] === "activateAgentSetup")).toHaveLength(1);
});

test("a schedule removed on its page after this view turned it on no longer shows as on, and isn't added again", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done().textContent).toContain("Optimizer is on.");
  // The person removes its schedule on its page: added once, gone now.
  server.state.triggerTaskId = null;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(done().textContent).toContain("Optimizer is added.");
  expect(done().textContent).not.toContain("is on.");
  expect(done().textContent).not.toContain("Every Monday");
  expect(done().textContent).not.toContain("Add its trigger");
  expect(client.calls.filter((call) => call[0] === "activateAgentSetup")).toHaveLength(1);
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
});

test("a trigger that stands wins over this view's failed one: once another view adds it, it shows as on", async () => {
  const client = fakeAgentsClient([], {
    templates: [optimizer],
    createTaskError: new Error("The scheduler refused it."),
  });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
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
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done().textContent).toContain("Its trigger isn't on yet.");
  // Another view's trigger then stands; a later read shows it.
  server.state.triggerAdded = true;
  server.state.triggerTaskId = "task-from-other-view";
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(done().textContent).toContain("Optimizer is on.");
  expect(done().textContent).not.toContain("Add its trigger");
  expect(client.calls.filter((call) => call[0] === "activateAgentSetup")).toHaveLength(1);
});

test("Add its trigger, pressed twice, adds one schedule through the setup at its revision, with no plan, name or run", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.agentAdded = true;
  server.state.active = true;
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  await flush();
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  await act(async () => {
    button(done(), "Add its trigger").click();
    button(done(), "Add its trigger").click();
  });
  await flush();
  const activations = client.calls.filter((call) => call[0] === "activateAgentSetup");
  expect(activations).toHaveLength(1);
  const retry = activations[0]![3] as Record<string, unknown>;
  expect(retry.expectedRevision).toBe(server.state.revision);
  expect(retry.plan).toBeUndefined();
  expect(retry.name).toBeUndefined();
  expect(retry.trigger).toBeTruthy();
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
  expect(client.calls.some((call) => call[0] === "createAgentFromTemplate")).toBe(false);
  expect(client.calls.some((call) => call[0] === "triggerScheduledTask")).toBe(false);
  expect(done().textContent).toContain("Optimizer is on.");
});

test("after a reload, a schedule whose trigger isn't on offers Add its trigger through the setup, not its page", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.agentAdded = true;
  server.state.active = true;
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  await flush();
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done().textContent).toContain("Its trigger isn't on yet.");
  expect(done().textContent).not.toContain("Add it on its page");
  await act(async () => button(done(), "Add its trigger").click());
  await flush();
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
  expect(done().textContent).toContain("Optimizer is on.");
});

test("an event's Turn on whose trigger is still being set up closes the step and shows it on with a note", async () => {
  const { server, container, dialog, activations } = await eventReview();
  server.state.schedulerDown = true;
  await act(async () => button(dialog, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect(server.state.triggerAdded).toBe(true);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done().textContent).toContain("is on.");
  expect(done().textContent).toContain("Its schedule is still being set up");
  expect(done().textContent).not.toContain("Add its trigger");
  server.state.triggerPending = false;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(done().textContent).not.toContain("still being set up");
  expect(activations()).toHaveLength(1);
});

/** Two open views of one setup chat, each re-rendered with its own props. */
async function twoViews() {
  const views = [0, 1].map(() => {
    const container = document.createElement("div");
    document.body.append(container);
    return { container, root: createRoot(container) };
  });
  return {
    containers: views.map((view) => view.container),
    async show(nodes: [ReactNode, ReactNode]) {
      await act(async () => {
        views[0]!.root.render(nodes[0]);
        views[1]!.root.render(nodes[1]);
      });
      await flush();
    },
    async close() {
      await act(async () => {
        for (const view of views) view.root.unmount();
      });
      for (const view of views) view.container.remove();
    },
  };
}

test("Connected is told once, by the view that connected, and waits while the chat asks a question", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  withSetupServer(client, WEEKLY);
  const sent: string[][] = [[], []];
  const view = (index: number, slackConnected: boolean, status = "idle") => (
    <AgentsTestHost
      context={setupContext(client, {
        githubStatus: { status: "bound" },
        workspaceCapabilityCatalog: [slackItem(slackConnected)],
      })}
    >
      <AgentSetupReview
        session={setupSession(WEEKLY, { status })}
        events={[{ type: "turn.completed" } as never]}
        onSend={async (text) => {
          sent[index]!.push(text);
          return null;
        }}
      />
    </AgentsTestHost>
  );
  const views = await twoViews();
  try {
    await views.show([view(0, false), view(1, false)]);
    // Connect is used in the first view, while the chat waits on a question.
    const card = views.containers[0]!.querySelector<HTMLElement>(
      "[data-agent-setup-connect] > div",
    )!;
    await act(async () => card.click());
    await views.show([view(0, false, "requires_action"), view(1, false, "requires_action")]);
    await views.show([view(0, true, "requires_action"), view(1, true, "requires_action")]);
    expect(sent).toEqual([[], []]);
    // The question answered, the chat hears it once, from that view only.
    await views.show([view(0, true), view(1, true)]);
    expect(sent).toEqual([["Connected Slack."], []]);
    await views.show([view(0, true), view(1, true)]);
    expect(sent).toEqual([["Connected Slack."], []]);
  } finally {
    await views.close();
  }
});

test("an event whose trigger isn't added says so after a reload, and Add its trigger reopens it", async () => {
  const client = fakeAgentsClient([makeAgent({ id: "agent-of-setup" as never })], {
    templates: [incident],
  });
  const server = withSetupServer(client, ANOTHER_EVENT, "incident-responder");
  server.state.active = true;
  server.state.agentAdded = true;
  const context = setupContext(client, { clientConfig: { eventTriggers: { enabled: true } } });
  const container = await render(
    <AgentsTestHost context={context}>
      <AgentSetupReview
        session={setupSession(ANOTHER_EVENT, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const done = container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  expect(done.textContent).toContain("Its trigger isn't on yet.");
  await act(async () => button(done, "Add its trigger").click());
  await flush();
  expect(client.calls.some((call) => call[0] === "getAgent")).toBe(true);
  const dialog = document.querySelector<HTMLElement>("[role='dialog']");
  expect(dialog).not.toBeNull();
  // The setup's trigger saves through the setup: no way around it from here.
  expect(dialog!.querySelector("[data-agent-trigger-full-form]")).toBeNull();
});

test("the setup chat asks nothing about scope, looks first and proposes its plan, never claiming it saved", () => {
  const instructions = model.agentSetupTemplateInstructions({
    template: { name: "Optimizer", instructions: "Find improvements." },
    choice: { ...(WEEKLY as object), tools: ["github.com"] } as never,
    events: [],
    tools: [],
  });
  expect(instructions).not.toContain("request_human_input");
  expect(instructions).toContain("Don't ask about its scope or priorities");
  expect(instructions).toContain("The review under this chat is where they pick its repositories");
  expect(instructions).toContain("take a first look as this agent. Read only");
  expect(instructions).toContain("save its plan with agent_setup_plan_save");
  expect(instructions).toContain("Don't repeat the plan in your message");
  expect(instructions).toContain("without that tool, write the plan in your message instead");
  expect(instructions).toContain("save the whole plan again after each change they agree to");
  expect(instructions).toContain("Never say a change is saved unless it was saved.");
  expect(instructions).not.toMatch(/three to five/iu);
  // No focus anywhere.
  expect(instructions).not.toMatch(/focus/iu);
  // A scope saved before (an older setup) is still said, and kept.
  const scoped = model.agentSetupTemplateInstructions({
    template: { name: "Optimizer", instructions: "Find improvements." },
    choice: { ...(WEEKLY as object), tools: ["github.com"], scope: "Payments" } as never,
    events: [],
    tools: [],
  });
  expect(scoped).toContain(
    "- Earlier they asked that it looks at: Payments. Keep its plan to that.",
  );
  // No contradiction: an older scope isn't "everything its tools reach".
  expect(scoped).not.toContain("everything its tools reach");
  expect(scoped).not.toMatch(/focus/iu);
  // Without tools: nothing to look at, said truthfully, and a plan from its job.
  const none = model.agentSetupTemplateInstructions({
    template: { name: "Optimizer", instructions: "Find improvements." },
    choice: { ...(WEEKLY as object), tools: [] } as never,
    events: [],
    tools: [],
  });
  expect(none).toContain("They chose no tools, so there is nothing to look at");
  expect(none).toContain("(or that there was nothing to look at), and save its plan");
  expect(none).not.toContain("take a first look");
  expect(none).not.toMatch(/focus/iu);
  // A reviewer's posting level is said once.
  const reviewing = model.agentSetupTemplateInstructions({
    template: { name: "PR reviewer", instructions: "Review." },
    choice: { ...(WEEKLY as object), tools: ["github.com"], posts: "bugs" } as never,
    events: [],
    tools: [],
  });
  expect(reviewing).toContain("- It posts critical issues and bugs.");
});

test("the review shows when it runs and what it uses, with no focus, with or without tools", async () => {
  for (const tools of [["github.com"], []]) {
    const client = fakeAgentsClient([], { templates: [optimizer] });
    const choice = { ...WEEKLY, tools };
    withSetupServer(client, choice);
    const container = await render(
      <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
        <AgentSetupReview
          session={setupSession(choice)}
          events={[{ type: "turn.completed" } as never]}
          onSend={async () => null}
        />
      </AgentsTestHost>,
    );
    const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
    expect(panel).not.toBeNull();
    expect(panel.querySelector("[data-review-when]")).not.toBeNull();
    expect(panel.querySelector("[data-review-focus]")).toBeNull();
    expect(panel.textContent).not.toMatch(/focus|Everything it can reach/iu);
    expect(panel.querySelector("input[placeholder*='look at first']")).toBeNull();
    container.remove();
  }
});

test("a scope saved before is kept through a change in the review and Turn on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const scoped = { ...WEEKLY, scope: "Payments API" };
  const server = withSetupServer(client, scoped);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(scoped)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.textContent).not.toContain("Payments API");
  // It shows with the plan, above the review, never silently.
  expect(container.querySelector("[data-review-scope]")?.textContent).toContain(
    "It looks at: Payments API",
  );
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  expect((server.state.choice as { scope: string | null }).scope).toBe("Payments API");
  expect(server.state.agentAdded).toBe(true);
});

/** A weekly setup's review, with Turn on's run-now trigger answering as `outcome`. */
async function runNowReview(choice: unknown, outcome: "started" | "failed" = "started") {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, choice);
  const fake = client as typeof client & Record<string, unknown>;
  fake.triggerScheduledTask = async (...args: unknown[]) => {
    client.calls.push(["triggerScheduledTask", ...args]);
    if (outcome === "failed") throw setupError(403, "forbidden", "Not allowed to run it.");
    return { id: args[1] };
  };
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(choice)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  const runs = () => client.calls.filter((call) => call[0] === "triggerScheduledTask");
  return { client, server, container, panel, runs };
}

test("a new schedule runs once now only when asked: Also run it now, then Turn on and run now", async () => {
  const { container, panel, runs, server } = await runNowReview(WEEKLY);
  const runNow = panel.querySelector<HTMLElement>("[data-turn-on-run-now]")!;
  expect(runNow.getAttribute("aria-checked")).toBe("false");
  expect(panel.textContent).toContain("Also run it now");
  await act(async () => runNow.click());
  const turnOn = panel.querySelector<HTMLButtonElement>("[data-turn-on]")!;
  expect(turnOn.textContent).toBe("Turn on and run now");
  // A second press while it works starts nothing more.
  await act(async () => {
    turnOn.click();
    turnOn.click();
  });
  await flush();
  expect(server.state.agentAdded).toBe(true);
  expect(runs()).toHaveLength(1);
  // Its schedule's own task, once, under an id that never starts a second run.
  expect(runs()[0]![2]).toBe(server.state.triggerTaskId);
  expect(runs()[0]![3]).toEqual({ triggerId: `agent-setup-first-run:${SESSION_ID}` });
  expect(container.querySelector("[data-agent-setup-done]")?.textContent).toContain(
    "Its first run has started.",
  );
});

test("a schedule saved while the scheduler can't set it up yet shows on with a note, and its asked-for first run starts once", async () => {
  const { client, container, panel, runs, server } = await runNowReview(WEEKLY);
  server.state.schedulerDown = true;
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on-run-now]")!.click());
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on]")!.click());
  await flush();
  expect(server.state.triggerAdded).toBe(true);
  const done = () => container.querySelector<HTMLElement>("[data-agent-setup-done]")!;
  // Saved, not failed: on, no retry or manual add, and no run on a schedule not set up.
  expect(done().textContent).toContain("Optimizer is on.");
  expect(done().textContent).toContain(
    "Its schedule is still being set up; that's retried automatically.",
  );
  expect(done().textContent).not.toContain("Add its trigger");
  expect(done().textContent).not.toContain("Add it on its page");
  // The asked-for run starts at the click, once, with its one id.
  expect(runs()).toHaveLength(1);
  expect(runs()[0]![2]).toBe(server.state.triggerTaskId);
  expect(runs()[0]![3]).toEqual({ triggerId: `agent-setup-first-run:${SESSION_ID}` });
  expect(done().textContent).toContain("Its first run has started.");
  // The scheduler sets it up: the note goes, and nothing more runs.
  server.state.triggerPending = false;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(done().textContent).not.toContain("still being set up");
  expect(runs()).toHaveLength(1);
  expect(client.calls.filter((call) => call[0] === "activateAgentSetup")).toHaveLength(1);
  expect(client.calls.filter((call) => call[0] === "createScheduledTask")).toHaveLength(1);
});

test("a schedule the scheduler can't accept says so with its fix, starts no run, and isn't read again", async () => {
  const { client, container, panel, runs, server } = await runNowReview(WEEKLY);
  server.state.scheduleRefused = true;
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on-run-now]")!.click());
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on]")!.click());
  await flush();
  expect(server.state.triggerAdded).toBe(true);
  const done = container.querySelector("[data-agent-setup-done]")?.textContent ?? "";
  expect(done).toContain("Optimizer is added.");
  expect(done).toContain("Its schedule couldn't be set up. Change it on its page.");
  expect(done).not.toContain("is on.");
  expect(done).not.toContain("still being set up");
  expect(done).not.toContain("Add its trigger");
  expect(runs()).toHaveLength(0);
  expect(client.calls.filter((call) => call[0] === "activateAgentSetup")).toHaveLength(1);
});

test("a first run that doesn't start leaves it on and says so, without claiming a run", async () => {
  const { container, panel, runs, server } = await runNowReview(WEEKLY, "failed");
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on-run-now]")!.click());
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on]")!.click());
  await flush();
  expect(server.state.agentAdded).toBe(true);
  expect(runs()).toHaveLength(1);
  const done = container.querySelector("[data-agent-setup-done]")?.textContent ?? "";
  expect(done).toContain("Optimizer is on.");
  expect(done).toContain("Its first run didn't start; run it from its page.");
  expect(done).not.toContain("has started");
});

test("only a schedule offers a run now: an agent run when asked doesn't", async () => {
  const { panel } = await runNowReview({ ...WEEKLY, when: { kind: "manual" } });
  expect(panel.querySelector("[data-turn-on-run-now]")).toBeNull();
  expect(panel.querySelector("[data-turn-on]")?.textContent).toBe("Turn on");
});

test("a run now is offered only to someone who may add and run schedules", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  withSetupServer(client, WEEKLY);
  const context = setupContext(client, GITHUB_ON) as { accessContext: AccessContextLike };
  context.accessContext.workspaceGrants[0]!.permissions = [
    "sessions:read",
    "sessions:create",
    "scheduled_tasks:manage",
  ];
  const container = await render(
    <AgentsTestHost context={context as never}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-turn-on-run-now]")).toBeNull();
  expect(panel.querySelector("[data-turn-on]")?.textContent).toBe("Turn on");
});

test("a run now asked for whose schedule can't be found starts nothing, and doesn't claim it is on", async () => {
  const { client, container, panel, runs } = await runNowReview(WEEKLY);
  const fake = client as typeof client & Record<string, unknown>;
  const activate = fake.activateAgentSetup as (...args: unknown[]) => Promise<{
    setup: Record<string, unknown>;
  }>;
  // On, but its schedule isn't visible to this person (access changed meanwhile).
  fake.activateAgentSetup = async (...args: unknown[]) => {
    const activated = await activate(...args);
    return { ...activated, setup: { ...activated.setup, triggerTaskId: null } };
  };
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on-run-now]")!.click());
  await act(async () => panel.querySelector<HTMLElement>("[data-turn-on]")!.click());
  await flush();
  expect(runs()).toHaveLength(0);
  const done = container.querySelector("[data-agent-setup-done]")?.textContent ?? "";
  // Added, but no schedule stands for this person: the server's record shows.
  expect(done).toContain("Optimizer is added.");
  expect(done).not.toContain("is on.");
  expect(done).not.toContain("has started");
});

type AccessContextLike = { workspaceGrants: { permissions: string[] }[] };

test("a change from another view stops Turn on, which then shows the latest", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  // Another device changes it before this view hears about it.
  server.state.choice = { ...WEEKLY, when: { kind: "manual" } };
  server.state.revision = 2;
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  const activation = client.calls.find((call) => call[0] === "activateAgentSetup")?.[3] as {
    expectedRevision: number;
  };
  expect(activation.expectedRevision).toBe(1);
  expect(server.state.agentAdded).toBe(false);
  expect(container.querySelector("[data-review-when]")?.textContent).toBe("Only when you ask");
});

/** A weekly setup's review whose chat saved `plan`. */
async function planReview(plan: string | null) {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const server = withSetupServer(client, WEEKLY);
  server.state.plan = plan;
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(WEEKLY)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  const activations = () =>
    client.calls
      .filter((call) => call[0] === "activateAgentSetup")
      .map((call) => call[3] as { expectedRevision: number; plan?: string });
  return { client, server, container, panel, activations };
}

test("the chat's saved plan shows once, above the review, and Turn on approves exactly it", async () => {
  const plan = "Rank the biggest cost savings first\nFlag slow CI jobs with their numbers";
  const { container, panel, server, activations } = await planReview(plan);
  const shown = container.querySelectorAll<HTMLElement>("[data-review-plan]");
  expect(shown).toHaveLength(1);
  expect(shown[0]!.textContent).toBe(`Its plan${plan}`);
  // Above the review, not one of its rows; the review keeps its own sections.
  expect(shown[0]!.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(panel.textContent).not.toContain("Rank the biggest");
  // Two presses before it renders still turn it on once.
  await act(async () => {
    button(panel, "Turn on").click();
    button(panel, "Turn on").click();
  });
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect(activations()[0]!.plan).toBe(plan);
  expect(server.state.agentAdded).toBe(true);
});

test("without a saved plan nothing shows above the review, and Turn on sends none", async () => {
  const { container, panel, server, activations } = await planReview(null);
  expect(container.querySelector("[data-review-plan]")).toBeNull();
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toHaveLength(1);
  expect("plan" in activations()[0]!).toBe(false);
  expect(server.state.agentAdded).toBe(true);
});

test("an older setup's scope shows with the new plan, and Remove takes it out before Turn on", async () => {
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const scoped = { ...WEEKLY, scope: "Payments API" };
  const server = withSetupServer(client, scoped);
  server.state.plan = "Rank the biggest cost savings first";
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(scoped)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async (text) => {
          sent.push(text);
          return null;
        }}
      />
    </AgentsTestHost>,
  );
  const shown = container.querySelectorAll<HTMLElement>("[data-review-plan]");
  expect(shown).toHaveLength(1);
  expect(shown[0]!.textContent).toContain("It looks at: Payments API");
  expect(shown[0]!.textContent).toContain("Rank the biggest cost savings first");
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[aria-label='Remove what it looks at']")!.click(),
  );
  await flush();
  await flush();
  const update = client.calls.find((call) => call[0] === "updateAgentSetup")?.[3] as {
    expectedRevision: number;
    choice: { scope: string | null };
  };
  expect(update.expectedRevision).toBe(1);
  expect(update.choice.scope).toBeNull();
  // Removing a scope isn't removing access: the plan stays.
  expect("plan" in update).toBe(false);
  // The chat's earlier instructions kept its plan to that scope: it's told.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatch(/^Changed: .* It no longer looks only at Payments API\.$/u);
  expect(container.querySelector("[data-review-scope]")).toBeNull();
  expect(container.querySelector("[data-review-plan]")?.textContent).toContain(
    "Rank the biggest cost savings first",
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  const activation = client.calls.find((call) => call[0] === "activateAgentSetup")?.[3] as {
    expectedRevision: number;
    plan?: string;
  };
  expect(activation).toMatchObject({
    expectedRevision: 2,
    plan: "Rank the biggest cost savings first",
  });
  expect((server.state.choice as { scope: string | null }).scope).toBeNull();
  expect(server.state.agentAdded).toBe(true);
});

test("a plan the chat saves after the review loaded stops Turn on, which then shows it", async () => {
  for (const before of ["Check the logs", null]) {
    const { container, panel, server, activations } = await planReview(before);
    // The chat saves a new plan; this view hasn't heard of it yet.
    server.state.plan = "Check the logs\nList noisy alerts";
    server.state.revision = 2;
    await act(async () => button(panel, "Turn on").click());
    await flush();
    await flush();
    expect(activations()).toHaveLength(1);
    expect(activations()[0]!.plan ?? null).toBe(before);
    expect(server.state.agentAdded).toBe(false);
    const shown = container.querySelector<HTMLElement>("[data-review-plan]")!;
    expect(shown.textContent).toBe("Its planCheck the logs\nList noisy alerts");
    // The next press approves the plan now shown.
    await act(async () => button(panel, "Turn on").click());
    await flush();
    await flush();
    expect(activations()).toHaveLength(2);
    expect(activations()[1]).toMatchObject({
      expectedRevision: 2,
      plan: "Check the logs\nList noisy alerts",
    });
    expect(server.state.agentAdded).toBe(true);
    container.remove();
  }
});

test("tools that fit a source only by a word in their name are suggested, never chosen", () => {
  const tools = [
    ...TOOLS,
    { key: "elasticemail.com", name: "Elastic Email", logo: null, why: null, connected: true },
    {
      key: "pg.example.com",
      name: "Postgres (prod, read-write)",
      logo: null,
      why: null,
      connected: true,
    },
  ];
  const logs = incident.setup.sources.find((source) => source.label === "Logs and traces")!;
  // Elastic Email is no log store.
  expect(model.agentSetupSourceMatches(logs, tools)).not.toContain("elasticemail.com");
  const queries = optimizer.setup.sources.find((source) => source.label === "Query analytics")!;
  expect(model.agentSetupSourceMatches(queries, tools)).toContain("pg.example.com");
  const choice = model.initialAgentSetupChoice({
    template: optimizer as never,
    tools,
    timeZone: "UTC",
  });
  expect(choice.tools).not.toContain("pg.example.com");
  expect(choice.tools).not.toContain("grafana.example.com");
});

test("a reviewer is asked what it posts: critical issues and bugs unless changed", async () => {
  expect(model.agentSetupTemplatePosts(reviewer)).toBe("bugs");
  expect(model.agentSetupTemplatePosts(optimizer)).toBeNull();
  const client = fakeAgentsClient([], { templates: [reviewer] });
  const starts: AgentSetupStart[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="pr-reviewer"
        startChat={async (start) => {
          starts.push(start);
          return true;
        }}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const posts = card.querySelector<HTMLElement>("[data-setup-posts]")!;
  expect(posts.querySelector("h3")?.textContent).toBe("What should it post?");
  expect(posts.querySelector("[data-setup-summary]")?.textContent).toBe("Critical issues and bugs");
  await act(async () =>
    posts.querySelector<HTMLElement>("[aria-label='Change what it posts']")!.click(),
  );
  const options = [...posts.querySelectorAll<HTMLElement>("[role='radio']")];
  expect(options.map((entry) => entry.textContent)).toEqual([
    "Critical issues onlySecurity holes, data loss and broken builds or behaviour.",
    "Critical issues and bugsLeaves out style and nits.",
    "Everything, including nitsEach marked critical, bug or nit.",
  ]);
  expect(posts.textContent).toContain("It reviews everything either way.");
  await act(async () => options[0]!.click());
  await act(async () => button(card, "Continue").click());
  await flush();
  const start = starts[0]!;
  expect(start.text).toContain("Post critical issues only.");
  expect((start.metadata.agentSetup as { choice: object }).choice).toMatchObject({
    posts: "critical",
  });
});

test("a chosen tool that isn't connected connects from the card, and the choices are kept", async () => {
  window.sessionStorage.clear();
  const client = fakeAgentsClient([], { templates: [optimizer] });
  const connects: string[] = [];
  const page = (
    <AgentsTestHost
      context={setupContext(client, {
        workspaceCapabilityCatalog: [catalogItem("neon.com", "Neon Postgres", false)],
      })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="optimizer"
        startChat={async () => true}
        onConnect={(tool) => connects.push(tool.key)}
      />
    </AgentsTestHost>
  );
  let container = await render(page);
  let card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  // GitHub has no way to connect here in this test (its readiness doesn't say how).
  await act(async () => card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click());
  expect(card.querySelector("[data-setup-connect='github.com']")).toBeNull();
  // Neon Postgres is in the catalog: Connect on its row.
  await act(async () => card.querySelector<HTMLElement>("[aria-label='Add a tool']")!.click());
  await flush();
  const neon = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((entry) =>
    entry.textContent?.includes("Neon Postgres"),
  )!;
  await act(async () => neon.click());
  await flush();
  const connect = card.querySelector<HTMLButtonElement>("[data-setup-connect='neon.com']")!;
  expect(connect.textContent).toBe("Connect");
  expect(connect.getAttribute("aria-label")).toBe("Connect Neon Postgres");
  // As tall as the rows' other controls on a touch screen (44px).
  expect(connect.className).toContain("pointer-coarse:h-11");
  await act(async () => connect.click());
  expect(connects).toEqual(["neon.com"]);
  // Back from signing in: the same choices, Neon included.
  await unmount();
  container = await render(page);
  card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  for (const key of ["github.com", "neon.com"]) {
    expect(
      card.querySelector<HTMLElement>(`[data-setup-tool='${key}']`)?.getAttribute("aria-checked"),
    ).toBe("true");
  }
  window.sessionStorage.clear();
});

test("the incident responder keeps Alerts, Schedule and When asked in view, each with its own details", async () => {
  expect(model.agentSetupStartsOnAlerts(incident as never)).toBe(true);
  expect(model.agentSetupStartsOnAlerts(optimizer as never)).toBe(false);
  expect(model.agentSetupStartsOnAlerts(reviewer as never)).toBe(false);
  const client = fakeAgentsClient([], { templates: [incident] });
  let continued: Record<string, unknown> | null = null;
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, { clientConfig: { eventTriggers: { enabled: true } } })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="incident-responder"
        startChat={async (start) => {
          continued = start.metadata as Record<string, unknown>;
          return true;
        }}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const segments = () => [
    ...card.querySelectorAll<HTMLElement>("[data-setup-when] [role='radio']"),
  ];
  const summary = () => card.querySelector("[data-setup-when-summary]")?.textContent;
  // In view from the start, not behind a pencil or a link.
  expect(segments().map((segment) => segment.textContent)).toEqual([
    "Alerts",
    "Schedule",
    "When asked",
  ]);
  expect(segments()[0]!.getAttribute("aria-checked")).toBe("true");
  expect(summary()).toBe("When an alert arrives");
  expect(card.querySelector("[data-setup-when-note], [data-setup-when-alternative]")).toBeNull();
  expect(card.querySelector("[data-setup-when-section]")!.textContent).not.toMatch(/webhook/i);
  // Its other events are one pencil away.
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change its event']")!.click(),
  );
  const eventCards = [...card.querySelectorAll<HTMLElement>("[data-setup-events] [role='radio']")];
  expect(eventCards.map((entry) => entry.textContent)).toEqual([
    "When an alert arrives",
    "When someone posts in a Slack channel",
    expect.stringContaining("Another event"),
  ]);
  await act(async () => eventCards[1]!.click());
  await act(async () => card.querySelector<HTMLElement>("[aria-label='Done: its event']")!.click());
  expect(summary()).toBe("When someone posts in a Slack channel");
  // Schedule: its daily 08:00 log check, its time open only on demand.
  await act(async () => segments()[1]!.click());
  expect(summary()).toMatch(/^Every day at 08:00, /u);
  expect(card.querySelector("[data-setup-when-section] input")).toBeNull();
  await act(async () => card.querySelector<HTMLElement>("[aria-label='Change its time']")!.click());
  // Only what a schedule can run: no monthly, which the API can't set up yet.
  await act(async () =>
    card.querySelector<HTMLElement>("[data-setup-when-section] [role='combobox']")!.click(),
  );
  expect([...document.querySelectorAll("[role='option']")].map((node) => node.textContent)).toEqual(
    [
      "Every dayIncluding weekends",
      "Every weekdayMonday to Friday",
      "Every weekOn the days you pick",
    ],
  );
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  const time = card.querySelector<HTMLInputElement>(
    "[data-setup-when-section] input[placeholder='08:00']",
  )!;
  await act(async () => setInputValue(time, "07:30"));
  await act(async () => card.querySelector<HTMLElement>("[aria-label='Done: its time']")!.click());
  expect(summary()).toMatch(/^Every day at 07:30, /u);
  // Back and forth: each keeps its own details.
  await act(async () => segments()[0]!.click());
  expect(summary()).toBe("When someone posts in a Slack channel");
  await act(async () => segments()[2]!.click());
  expect(summary()).toBe("It runs when you ask in its chat, or mention it in another.");
  expect(
    card.querySelector("[aria-label='Change its time'], [aria-label='Change its event']"),
  ).toBeNull();
  await act(async () => segments()[1]!.click());
  expect(summary()).toMatch(/^Every day at 07:30, /u);
  // No model line beside Continue.
  expect(card.textContent).not.toMatch(/Uses /u);
  await act(async () => button(card, "Continue").click());
  await flush();
  const chosen = (continued as { agentSetup?: { choice?: { when?: unknown } } } | null)?.agentSetup
    ?.choice?.when as { kind: string; cadence?: { rule: { time: string } } } | undefined;
  expect(chosen?.kind).toBe("schedule");
  expect(chosen?.cadence?.rule.time).toBe("07:30");
});

test("without event triggers, the incident responder's Alerts says why and can't be picked", async () => {
  const client = fakeAgentsClient([], { templates: [incident] });
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, { clientConfig: { eventTriggers: { enabled: false } } })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="incident-responder"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const alerts = card.querySelector<HTMLElement>("[data-setup-when] [role='radio']")!;
  expect(alerts.textContent).toBe("Alerts");
  expect(alerts.hasAttribute("disabled") || alerts.getAttribute("aria-disabled") === "true").toBe(
    true,
  );
  expect(alerts.getAttribute("aria-checked")).toBe("false");
  expect(card.querySelector("[data-setup-events-off]")).not.toBeNull();
});

test("the review says once that an alert's webhook comes in the trigger step", async () => {
  const alert = { ...WEEKLY, when: { kind: "event", key: "template:0" } };
  const client = fakeAgentsClient([], { templates: [incident] });
  withSetupServer(client, alert, "incident-responder");
  const container = await render(
    <AgentsTestHost
      context={setupContext(client, {
        ...GITHUB_ON,
        clientConfig: { eventTriggers: { enabled: true } },
      })}
    >
      <AgentSetupReview
        session={setupSession(alert, {}, "incident-responder")}
        events={[{ type: "turn.completed" } as never]}
        onSend={async () => null}
      />
    </AgentsTestHost>,
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  expect(panel.querySelector("[data-review-when]")?.textContent).toBe("When an alert arrives");
  expect(panel.textContent).toContain("You get its webhook URL in the next step.");
  expect(panel.textContent!.split("webhook")).toHaveLength(2);
});

test("a trigger's failure reads as the server's sentence, never a raw API error", () => {
  expect(review.agentSetupTriggerErrorText({ message: "Ask an admin to connect GitHub." })).toBe(
    "Ask an admin to connect GitHub.",
  );
  expect(review.agentSetupTriggerErrorText({ message: "API 409: conflict. Reference: abc." })).toBe(
    "Add its trigger on its page.",
  );
  expect(review.agentSetupTriggerErrorText({ message: "  " })).toBe("Add its trigger on its page.");
});

test("the setup chat's plan tool is never offered in a tool picker, even without the server's list", () => {
  const policy = sessionTools.clientFirstPartyMcpToolPolicy({});
  expect(policy.allowed).not.toContain("agent_setup_plan_save");
  expect(policy.allowed).toContain("bot_template_save");
  const options = sessionTools
    .firstPartySessionToolOptionsFor(undefined)
    .map((option) => option.id);
  expect(options).not.toContain("agent_setup_plan_save");
  expect(options).toContain("bot_template_save");
  // The picker's own list matches the contracts' tools that no selection holds.
  const { FIRST_PARTY_MCP_TOOL_NAMES, isUnselectableFirstPartyMcpTool } = contracts;
  expect([...sessionTools.UNSELECTABLE_FIRST_PARTY_MCP_TOOLS].sort()).toEqual(
    FIRST_PARTY_MCP_TOOL_NAMES.filter((name) => isUnselectableFirstPartyMcpTool(name)).sort(),
  );
});

// --- Where Done sits, and who is offered Slack updates -------------------------

/** Done sits inside the heading's own line, never on a row of its own. */
function doneOnHeading(section: HTMLElement) {
  const done = section.querySelector<HTMLElement>("[data-setup-done]");
  expect(done).not.toBeNull();
  const heading = done!.closest<HTMLElement>("[data-setup-heading]");
  expect(heading).not.toBeNull();
  expect(heading!.querySelector("h3")).not.toBeNull();
  // The heading's line comes first in its section.
  expect(section.querySelector("[data-setup-heading]")).toBe(heading);
}

test("Done sits on its heading's line in every editor, and the incident's control stays put", async () => {
  const client = fakeAgentsClient([], { templates: [reviewer, incident] });
  const reviewerPage = await render(
    <AgentsTestHost context={setupContext(client)}>
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="pr-reviewer"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const card = reviewerPage.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const whenSection = card.querySelector<HTMLElement>("[data-setup-when-section]")!;
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
  );
  doneOnHeading(whenSection);
  await act(async () =>
    card.querySelector<HTMLElement>("[aria-label='Done: When should it run?']")!.click(),
  );
  expect(whenSection.querySelector("[data-setup-done]")).toBeNull();
  const posts = card.querySelector<HTMLElement>("[data-setup-posts]")!;
  await act(async () =>
    posts.querySelector<HTMLElement>("[aria-label='Change what it posts']")!.click(),
  );
  doneOnHeading(posts);
  await act(async () =>
    posts.querySelector<HTMLElement>("[aria-label='Done: What should it post?']")!.click(),
  );
  expect(posts.querySelector("[data-setup-done]")).toBeNull();
  expect(posts.querySelector("[aria-label='Change what it posts']")).not.toBeNull();

  const incidentPage = await render(
    <AgentsTestHost
      context={setupContext(client, { clientConfig: { eventTriggers: { enabled: true } } })}
    >
      <AgentSetupPage
        workspaceId={WORKSPACE_ID}
        templateKey="incident-responder"
        startChat={async () => true}
      />
    </AgentsTestHost>,
  );
  const incidentCard = incidentPage.querySelector<HTMLElement>("[data-agent-setup-card]")!;
  const section = incidentCard.querySelector<HTMLElement>("[data-setup-when-section]")!;
  const control = section.querySelector("[data-setup-when]");
  // The control is the same element, right after the heading, open or closed.
  const afterHeading = () => section.querySelector("[data-setup-heading]")?.nextElementSibling;
  expect(afterHeading()).toBe(control);
  for (const [change, done] of [
    ["Change its event", "Done: its event"],
    ["Change its time", "Done: its time"],
  ] as const) {
    if (change === "Change its time") {
      await act(async () =>
        section.querySelectorAll<HTMLElement>("[data-setup-when] [role='radio']")[1]!.click(),
      );
    }
    await act(async () => section.querySelector<HTMLElement>(`[aria-label='${change}']`)!.click());
    doneOnHeading(section);
    expect(section.querySelector("[data-setup-when]")).toBe(control);
    expect(afterHeading()).toBe(control);
    await act(async () => section.querySelector<HTMLElement>(`[aria-label='${done}']`)!.click());
    expect(section.querySelector("[data-setup-done]")).toBeNull();
    expect(section.querySelector("[data-setup-when]")).toBe(control);
    expect(section.querySelector(`[aria-label='${change}']`)).not.toBeNull();
  }
  // When asked has nothing to edit, so no Done.
  await act(async () =>
    section.querySelectorAll<HTMLElement>("[data-setup-when] [role='radio']")[2]!.click(),
  );
  expect(section.querySelector("[data-setup-done]")).toBeNull();
});

test("a PR reviewer posts on the pull request and isn't offered Slack updates; other jobs still are", async () => {
  const client = fakeAgentsClient([], { templates: [reviewer, optimizer, incident] });
  const offered: Record<string, boolean> = {};
  for (const templateKey of ["pr-reviewer", "optimizer", "incident-responder"]) {
    const container = await render(
      <AgentsTestHost
        context={setupContext(client, { clientConfig: { eventTriggers: { enabled: true } } })}
      >
        <AgentSetupPage
          workspaceId={WORKSPACE_ID}
          templateKey={templateKey}
          startChat={async () => true}
        />
      </AgentsTestHost>,
    );
    const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
    offered[templateKey] = card.querySelector("[data-setup-updates-switch]") !== null;
    if (templateKey === "pr-reviewer") {
      expect(card.textContent).not.toMatch(/Also post to Slack/u);
      // Its posting level is still asked.
      expect(card.querySelector("[data-setup-posts]")).not.toBeNull();
    }
  }
  expect(offered).toEqual({ "pr-reviewer": false, optimizer: true, "incident-responder": true });
});

test("a PR reviewer's Change offers no Slack updates, but one saved before shows and can be removed", async () => {
  for (const updates of [null, { channel: "#eng" }]) {
    const choice = { ...WEEKLY, updates, posts: "bugs" };
    const client = fakeAgentsClient([], { templates: [reviewer] });
    const server = withSetupServer(client, choice, "pr-reviewer");
    const container = await render(
      <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
        <AgentSetupReview
          session={setupSession(choice, {}, "pr-reviewer")}
          events={[{ type: "turn.completed" } as never]}
          onSend={async () => null}
        />
      </AgentsTestHost>,
    );
    const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
    // A saved destination is disclosed in the review; none is invented.
    expect(panel.querySelector("[data-review-updates]") !== null).toBe(updates !== null);
    await act(async () => button(container, "Change").click());
    const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
    const toggle = card.querySelector<HTMLElement>("[data-setup-updates-switch]");
    if (updates === null) {
      expect(toggle).toBeNull();
      continue;
    }
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(card.querySelector<HTMLInputElement>("[data-setup-updates-channel]")?.value).toBe(
      "#eng",
    );
    await act(async () => toggle!.click());
    // Off, it stays in view so it can be turned back on.
    expect(card.querySelector("[data-setup-updates-switch]")?.getAttribute("aria-checked")).toBe(
      "false",
    );
    await act(async () => button(card, "Continue").click());
    await flush();
    expect((server.state.choice as { updates: unknown }).updates).toBeNull();
    expect((server.state.choice as { posts: unknown }).posts).toBe("bugs");
  }
});

// --- A review edit and the chat's plan -----------------------------------------

/** A review over WEEKLY (or `choice`) with a plan, recording what the chat is told. */
async function reviewWithPlan(
  choice: object = WEEKLY,
  plan: string | null = "Check the logs",
  templateKey = "optimizer",
) {
  const client = fakeAgentsClient([], { templates: [optimizer, triage] });
  const server = withSetupServer(client, choice, templateKey);
  server.state.plan = plan;
  const sent: string[] = [];
  const container = await render(
    <AgentsTestHost context={setupContext(client, GITHUB_ON)}>
      <AgentSetupReview
        session={setupSession(choice, {}, templateKey)}
        events={[{ type: "turn.completed" } as never]}
        onSend={async (text) => {
          sent.push(text);
          return null;
        }}
      />
    </AgentsTestHost>,
  );
  const updates = () =>
    client.calls
      .filter((call) => call[0] === "updateAgentSetup")
      .map((call) => call[3] as { expectedRevision: number; choice?: unknown; plan?: unknown });
  const activations = () =>
    client.calls
      .filter((call) => call[0] === "activateAgentSetup")
      .map((call) => call[3] as { expectedRevision: number; plan?: string });
  return { client, server, container, sent, updates, activations };
}

test("a review edit made while the chat saved only its plan is kept, once, and shows that plan", async () => {
  const { container, server, sent, updates, activations } = await reviewWithPlan();
  // The chat saves a new plan: same choice, next revision. This view hasn't heard.
  server.state.plan = "Check the logs\nList noisy alerts";
  server.state.revision = 2;
  const rule = container.querySelector<HTMLElement>("[data-review-rule]")!;
  await choose(rule, "Block", "Ask first");
  await flush();
  expect(updates().map((update) => update.expectedRevision)).toEqual([1, 2]);
  expect(server.state.revision).toBe(3);
  expect((server.state.choice as { approvals: unknown[] }).approvals).not.toEqual([]);
  // The chat's plan is kept and now shown; Turn on approves exactly it.
  expect(server.state.plan).toBe("Check the logs\nList noisy alerts");
  expect(container.querySelector("[data-review-plan]")?.textContent).toBe(
    "Its planCheck the logs\nList noisy alerts",
  );
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toEqual([
    expect.objectContaining({ expectedRevision: 3, plan: "Check the logs\nList noisy alerts" }),
  ]);
  expect(server.state.agentAdded).toBe(true);
  // An approval takes nothing away: the chat isn't asked to redo its plan.
  expect(sent).toEqual([]);
});

test("an approval set back to Block clears a plan that may count on it; loosening one keeps it", async () => {
  const MERGE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const ASK = {
    ...WEEKLY,
    approvals: [
      { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
      { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
    ],
  };
  // Tightened: Ask first back to its own Block takes access away.
  {
    const { container, server, sent, updates } = await reviewWithPlan(ASK, "Merge when green");
    const merge = container.querySelector<HTMLElement>(`${MERGE} p`)!.textContent!;
    await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
    await flush();
    expect(updates()).toEqual([expect.objectContaining({ expectedRevision: 1, plan: null })]);
    expect((server.state.choice as { approvals: unknown[] }).approvals).toEqual([]);
    expect(server.state.plan).toBeNull();
    expect(container.querySelector("[data-review-plan]")).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^Changed: .*Update its plan to fit\.$/u);
    // Block is its own approval (no rule left), and the chat still hears it.
    expect(sent[0]).toContain(` Approvals: ${merge}: Block. Update its plan to fit.`);
    container.remove();
  }
  // Loosened: Block to Ask first takes nothing away. The plan stays and the
  // chat isn't asked for another.
  {
    const { container, server, sent, updates } = await reviewWithPlan(WEEKLY, "Merge when green");
    await choose(container.querySelector<HTMLElement>(MERGE)!, "Block", "Ask first");
    await flush();
    expect(updates()).toHaveLength(1);
    expect("plan" in updates()[0]!).toBe(false);
    expect(server.state.plan).toBe("Merge when green");
    expect(sent).toEqual([]);
    container.remove();
  }
  // Tightened while the chat saved its first plan: that plan goes too, and
  // the chat is asked for one that fits.
  {
    const { container, server, sent, updates } = await reviewWithPlan(ASK, null);
    server.state.plan = "Merge when green";
    server.state.revision = 2;
    await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
    await flush();
    expect(updates().map((update) => [update.expectedRevision, update.plan])).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(server.state.plan).toBeNull();
    expect((server.state.choice as { approvals: unknown[] }).approvals).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^Changed: .*Update its plan to fit\.$/u);
    container.remove();
  }
});

test("a change queued behind a Block that failed still clears the plan, and the chat hears the approvals", async () => {
  const MERGE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const ASK = {
    ...WEEKLY,
    scope: "Payments API",
    approvals: [
      { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
      { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
    ],
  };
  const { client, container, server, sent, updates, activations } = await reviewWithPlan(
    ASK,
    "Merge when green",
  );
  const merge = container.querySelector<HTMLElement>(`${MERGE} p`)!.textContent!;
  // The Block's save hangs, then fails; the scope's Remove is queued behind it.
  const fake = client as typeof client & Record<string, unknown>;
  const real = fake.updateAgentSetup as (...args: unknown[]) => Promise<unknown>;
  let fail!: () => void;
  const failing = new Promise<void>((resolve) => {
    fail = resolve;
  });
  let first = true;
  fake.updateAgentSetup = async (...args: unknown[]) => {
    if (!first) return real(...args);
    first = false;
    client.calls.push(["updateAgentSetup", ...(args as [string, string, unknown])]);
    await failing;
    throw new Error("Network down");
  };
  await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[aria-label='Remove what it looks at']")!.click(),
  );
  await act(async () => fail());
  await flush();
  await flush();
  // The queued save carries the Block the failed one didn't save, so it
  // clears the plan too.
  expect(updates().map((update) => [update.expectedRevision, update.plan])).toEqual([
    [1, null],
    [1, null],
  ]);
  expect((server.state.choice as { approvals: unknown[]; scope: unknown }).approvals).toEqual([]);
  expect((server.state.choice as { scope: unknown }).scope).toBeNull();
  expect(server.state.plan).toBeNull();
  expect(container.querySelector("[data-review-plan]")).toBeNull();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(` Approvals: ${merge}: Block. Update its plan to fit.`);
  // Turn on approves no plan: the old one can't come back.
  const panel = container.querySelector<HTMLElement>("[data-agent-setup-review]")!;
  await act(async () => button(panel, "Turn on").click());
  await flush();
  await flush();
  expect(activations()).toEqual([expect.objectContaining({ expectedRevision: 2 })]);
  expect(activations()[0]!.plan).toBeUndefined();
});

/** Holds the next setup save until released; it then saves, or fails when `fail` is set. */
function holdNextSave(client: ReturnType<typeof fakeAgentsClient>) {
  const fake = client as typeof client & Record<string, unknown>;
  const real = fake.updateAgentSetup as (...args: unknown[]) => Promise<unknown>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const control = { release, failNext: false };
  let first = true;
  fake.updateAgentSetup = async (...args: unknown[]) => {
    if (first) {
      first = false;
      await held;
      return real(...args);
    }
    if (control.failNext) {
      client.calls.push(["updateAgentSetup", ...(args as [string, string, unknown])]);
      throw new Error("Network down");
    }
    return real(...args);
  };
  return control;
}

test("two restrictions queued one behind the other ask once for a plan, with both", async () => {
  const MERGE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const OPEN = "[data-review-rule='github.com:create_pull_request,pull_request_create']";
  const ASK = {
    ...WEEKLY,
    approvals: [
      { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
      { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
      { connector: "github.com", tool: "pull_request_create", permission: "ask" },
      { connector: "github.com", tool: "create_pull_request", permission: "ask" },
    ],
  };
  const { client, container, server, sent, updates } = await reviewWithPlan(
    ASK,
    "Merge when green",
    "triage",
  );
  const hold = holdNextSave(client);
  await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
  await choose(container.querySelector<HTMLElement>(OPEN)!, "Ask first", "Block");
  await act(async () => hold.release());
  await flush();
  await flush();
  expect(updates().map((update) => [update.expectedRevision, update.plan])).toEqual([
    [1, null],
    [2, null],
  ]);
  expect((server.state.choice as { approvals: unknown[] }).approvals).toEqual([]);
  expect(server.state.plan).toBeNull();
  // One request, from the choice both saves left: never the first save's.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatch(/^Changed: /u);
  expect(sent[0]).toContain(
    " Approvals: Merge a pull request: Block; Open a pull request: Block. Update its plan to fit.",
  );
});

test("Turn on waiting on a queued save another view overtook still asks once for a plan", async () => {
  const MERGE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const OPEN = "[data-review-rule='github.com:create_pull_request,pull_request_create']";
  const ASK = {
    ...WEEKLY,
    approvals: [
      { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
      { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
      { connector: "github.com", tool: "pull_request_create", permission: "ask" },
      { connector: "github.com", tool: "create_pull_request", permission: "ask" },
    ],
  };
  const { client, container, server, sent, updates, activations } = await reviewWithPlan(
    ASK,
    "Merge when green",
    "triage",
  );
  const hold = holdNextSave(client);
  // Another view changes the setup just before the second save lands.
  const fake = client as typeof client & Record<string, unknown>;
  const held = fake.updateAgentSetup as (...args: unknown[]) => Promise<unknown>;
  let saveCount = 0;
  fake.updateAgentSetup = async (...args: unknown[]) => {
    saveCount += 1;
    if (saveCount === 2) {
      server.state.choice = { ...(server.state.choice as object), scope: "Payments API" };
      server.state.revision += 1;
    }
    return held(...args);
  };
  await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
  await choose(container.querySelector<HTMLElement>(OPEN)!, "Ask first", "Block");
  await act(async () => button(container, "Turn on").click());
  await act(async () => hold.release());
  await flush();
  await flush();
  await flush();
  // The first save cleared the plan; the second lost to the other view.
  expect(updates()).toHaveLength(2);
  expect(server.state.plan).toBeNull();
  // Nothing turned on, and the chat is still asked once, from the choice
  // this view saved last (the other view tells the chat of its own change).
  expect(activations()).toEqual([]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain(
    " Approvals: Merge a pull request: Block; Open a pull request: Ask first. Update its plan to fit.",
  );
  // The view shows the other view's choice, not the edit still pending.
  const open = container.querySelector<HTMLElement>(OPEN)!;
  expect(open.textContent).toContain("Ask first");
});

test("a save queued behind a Block that fails still asks for a plan, from what was saved", async () => {
  const MERGE = "[data-review-rule='github.com:merge_pull_request,pull_request_merge']";
  const ASK = {
    ...WEEKLY,
    scope: "Payments API",
    approvals: [
      { connector: "github.com", tool: "merge_pull_request", permission: "ask" },
      { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
    ],
  };
  const { client, container, server, sent, updates } = await reviewWithPlan(
    ASK,
    "Merge when green",
  );
  const hold = holdNextSave(client);
  await choose(container.querySelector<HTMLElement>(MERGE)!, "Ask first", "Block");
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[aria-label='Remove what it looks at']")!.click(),
  );
  hold.failNext = true;
  await act(async () => hold.release());
  await flush();
  await flush();
  // The Block saved and cleared the plan; the scope's Remove didn't save.
  expect(updates()).toHaveLength(2);
  expect(server.state.plan).toBeNull();
  expect((server.state.choice as { scope: unknown }).scope).toBe("Payments API");
  // The chat is asked once, for the choice that was saved.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatch(/^Changed: /u);
  expect(sent[0]).not.toContain("no longer looks only");
  expect(sent[0]).toContain(" Approvals: Merge a pull request: Block. Update its plan to fit.");
});

test("a review edit made while another view changed the choice isn't retried", async () => {
  const { container, server, updates } = await reviewWithPlan();
  // Another view changed the choice itself (the plan too, or not).
  server.state.choice = { ...WEEKLY, tools: [] };
  server.state.revision = 2;
  const rule = container.querySelector<HTMLElement>("[data-review-rule]")!;
  await choose(rule, "Block", "Ask first");
  await flush();
  expect(updates()).toHaveLength(1);
  expect(server.state.revision).toBe(2);
  expect((server.state.choice as { tools: string[] }).tools).toEqual([]);
});

test("taking access away clears a plan that may count on it and asks the chat for one that fits", async () => {
  const repository = {
    fullName: "acme/web",
    githubRepositoryId: 1,
    githubInstallationId: 9,
    defaultBranch: "main",
  };
  // A repository taken away in the review.
  {
    const choice = { ...WEEKLY, repositories: [repository] };
    const { container, server, sent, updates } = await reviewWithPlan(choice);
    await act(async () =>
      container.querySelector<HTMLElement>("[aria-label='Remove acme/web']")!.click(),
    );
    await flush();
    expect(updates()).toEqual([expect.objectContaining({ expectedRevision: 1, plan: null })]);
    expect(server.state.plan).toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^Changed: .*Update its plan to fit\.$/u);
    expect(container.querySelector("[data-review-plan]")).toBeNull();
    container.remove();
  }
  // A tool taken away through Change.
  {
    const { container, server, sent, updates } = await reviewWithPlan();
    await act(async () => button(container, "Change").click());
    const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
    await act(async () =>
      card.querySelector<HTMLElement>("[data-setup-tool='github.com']")!.click(),
    );
    await act(async () => button(card, "Continue").click());
    await flush();
    expect(updates()).toEqual([expect.objectContaining({ plan: null })]);
    expect(server.state.plan).toBeNull();
    expect(sent[0]).toMatch(/^Changed: .*Update its plan to fit\.$/u);
    container.remove();
  }
  // A change that takes nothing away keeps the plan; the chat hears the choice.
  {
    const { container, server, sent, updates } = await reviewWithPlan();
    await act(async () => button(container, "Change").click());
    const card = container.querySelector<HTMLElement>("[data-agent-setup-card]")!;
    await act(async () =>
      card.querySelector<HTMLElement>("[aria-label='Change when it runs']")!.click(),
    );
    // A new time (When asked would also stop its Slack updates, which takes access away).
    const time = card.querySelector<HTMLInputElement>("[data-setup-when-section] input")!;
    await act(async () => setInputValue(time, "10:00"));
    await act(async () => button(card, "Continue").click());
    await flush();
    expect(updates()).toHaveLength(1);
    expect("plan" in updates()[0]!).toBe(false);
    expect(server.state.plan).toBe("Check the logs");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("10:00");
    expect(sent[0]).not.toContain("Update its plan");
    container.remove();
  }
  // Without a plan, a repository taken away saves without a word to the
  // chat, and still clears any plan the chat may have saved meanwhile.
  {
    const choice = { ...WEEKLY, repositories: [repository] };
    const { container, sent, updates } = await reviewWithPlan(choice, null);
    await act(async () =>
      container.querySelector<HTMLElement>("[aria-label='Remove acme/web']")!.click(),
    );
    await flush();
    expect(updates()).toEqual([expect.objectContaining({ plan: null })]);
    expect(sent).toEqual([]);
    container.remove();
  }
});

test("the setup chat saves its plan again when a change means it no longer fits", () => {
  const text = model.agentSetupTemplateInstructions({
    template: optimizer as never,
    choice: model.parseAgentSetupChoice(WEEKLY)!,
    events: [],
    tools: TOOLS,
  });
  expect(text).toContain("save its plan again if it no longer fits");
  // The review clears a plan by the server's own rule (contracts).
  expect("agentSetupRemovesAccess" in model).toBe(false);
  const repo = (fullName: string) => ({ fullName, githubRepositoryId: 7, enabled: true });
  const rule = (permission: "ask" | "block") => ({
    connector: "linear.app",
    tool: "create_issue",
    permission,
  });
  expect(
    agentSetupRemovesAccess(
      model.parseAgentSetupChoice(WEEKLY)!,
      model.parseAgentSetupChoice({ ...WEEKLY, tools: ["github.com", "linear.app"] })!,
    ),
  ).toBe(false);
  expect(
    agentSetupRemovesAccess(
      model.parseAgentSetupChoice(WEEKLY)!,
      model.parseAgentSetupChoice({ ...WEEKLY, updates: null })!,
    ),
  ).toBe(true);
  // A renamed repository is the same repository.
  expect(
    agentSetupRemovesAccess(
      model.parseAgentSetupChoice({ ...WEEKLY, repositories: [repo("acme/web")] })!,
      model.parseAgentSetupChoice({ ...WEEKLY, repositories: [repo("acme/site")] })!,
    ),
  ).toBe(false);
  // A tool set back to Block, or a loosened approval removed, takes access away.
  expect(
    agentSetupRemovesAccess(
      model.parseAgentSetupChoice({ ...WEEKLY, approvals: [rule("ask")] })!,
      model.parseAgentSetupChoice({ ...WEEKLY, approvals: [rule("block")] })!,
    ),
  ).toBe(true);
  expect(
    agentSetupRemovesAccess(
      model.parseAgentSetupChoice({ ...WEEKLY, approvals: [rule("ask")] })!,
      model.parseAgentSetupChoice(WEEKLY)!,
    ),
  ).toBe(true);
});
