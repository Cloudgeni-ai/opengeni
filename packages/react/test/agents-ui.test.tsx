import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { moduleSource } from "../../testing/src/module-source";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactNode } from "react";
import {
  AGENT_INSTRUCTIONS_MAX_LENGTH,
  agentInitialsAvatar,
  NEW_AGENT_DEFAULT_INSTRUCTIONS,
  NEW_AGENT_DEFAULT_TOOL_PERMISSIONS,
  type AgentRepository,
} from "@opengeni/contracts";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// A semantic stand-in for the Radix menu: the same trigger and items, rendered
// in place, so the chip's choices can be read and clicked in happy-dom.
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
    DropdownMenuItem: ({
      children,
      onSelect,
      title,
      disabled,
    }: {
      children?: ReactNode;
      onSelect?: () => void;
      title?: string;
      disabled?: boolean;
    }) => (
      <button
        type="button"
        role="menuitem"
        title={title}
        disabled={disabled}
        onClick={() => onSelect?.()}
      >
        {children}
      </button>
    ),
  };
});

const { act, useEffect, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const kit = await import("./agents-test-kit");
const { AgentsPage, BOT_TEMPLATES_MOVED, SLACK_AGENTS_MOVED, duplicateNamesText } =
  await import("../src/app/components/agents/agents-page");
const { AgentPage, AgentSettingsPage } = await import("../src/app/components/agents/agent-page");
const { agentModelChange } = await import("../src/app/components/agents/agent-model");
const { useAgentSave } = await import("../src/app/components/agents/agent-save-queue");
const { ReadyMadeAgentPreview } =
  await import("../src/app/components/agents/ready-made-agent-preview");
const { AvailableApps, addedReadyMadeApp, availableTemplates } =
  await import("../src/app/components/artifacts/available-apps");
const { installReadyMadeApp } = await import("../src/app/lib/ready-made-apps");
const { logoTileHue } = await import("../src/ui/logo-tile");
const {
  NewAgentPage,
  EditAgentPage,
  INSTRUCTIONS_LONG_HINT,
  INSTRUCTIONS_OVER_LIMIT_HINT,
  ONLY_ME_UNAVAILABLE,
  ORGANIZATION_ACCESS_ADMIN_ONLY,
  agentChanges,
  lengthCount,
  lengthError,
} = await import("../src/app/components/agents/agent-form-page");
const { ComposerAgentChip } = await import("../src/app/components/agents/composer-agent-chip");
const { agentInitialsAvatarLite } = await import("../src/app/lib/agent-avatar");
const { duplicateAgentNames, parseAgentFile, agentErrorCode, agentFile, agentFileName } =
  await import("../src/app/lib/agents");
const { useComposerAgent, AGENT_ONLY_ME_UNAVAILABLE } =
  await import("../src/app/lib/composer-agent");
const { buildCreateSessionRequest } = await import("../src/app/lib/session-create");
const { userErrorText } = await import("../src/ui/api-error");
const { composerLaunchAgentId, parseComposerLaunchSearch } =
  await import("../src/app/lib/composer-launch");
const { sessionAgentRef, sessionAgentSourceLine } = await import("../src/app/lib/session-agent");
const { AGENT_TRIGGER_SHARED_DENIED } =
  await import("../src/app/components/agents/agent-trigger-model");

const { WORKSPACE_ID, makeAgent, fakeAgentsClient, appContext, AgentsTestHost } = kit;

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

let mounted: { unmount: () => void; container: HTMLElement } | null = null;
afterEach(async () => {
  if (mounted) {
    const current = mounted;
    await act(async () => current.unmount());
    current.container.remove();
    mounted = null;
  }
  window.localStorage.clear();
  window.sessionStorage.clear();
});

async function flush() {
  for (let index = 0; index < 4; index += 1) {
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

async function unmountCurrent() {
  const current = mounted;
  if (!current) return;
  await act(async () => current.unmount());
  current.container.remove();
  mounted = null;
}

/** Removes a row's entry the one way the agent page offers: Remove in the row's ⋯. */
async function removeFromMenu(container: HTMLElement, name: string) {
  // The menu stand-in renders its items in place, next to its ⋯ button.
  const controls = button(container, `More actions for ${name}`).closest<HTMLElement>(
    "[data-agent-row-controls]",
  )!;
  const item = [...controls.querySelectorAll<HTMLElement>("[role='menuitem']")].find(
    (entry) => entry.textContent?.trim() === "Remove",
  );
  if (!item) throw new Error(`No Remove in the menu for ${name}`);
  await act(async () => item.click());
  await flush();
}

function button(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (element) =>
      element.textContent?.trim() === name || element.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`No button named ${name}`);
  return found;
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

// --- helpers -----------------------------------------------------------------

test("the header's initials match the contracts' for an agent without an icon", () => {
  for (const [name, id] of [
    ["Release manager", "aaaaaaaa-aaaa-4aaa-8aaa-000000000001"],
    ["data", "bbbbbbbb-bbbb-4bbb-8bbb-000000000002"],
    ["  Øyvind   Ås  ", "cccccccc-cccc-4ccc-8ccc-000000000003"],
    ["🤖 bot", "dddddddd-dddd-4ddd-8ddd-000000000004"],
    ["!!!", "eeeeeeee-eeee-4eee-8eee-000000000005"],
  ] as const) {
    expect(agentInitialsAvatarLite(name, id)).toEqual(agentInitialsAvatar(name, id));
  }
});

test("a .bot.json file imports as an agent whose setup text is its Instructions", () => {
  const parsed = parseAgentFile(
    JSON.stringify({
      format: "opengeni.bot-template",
      version: 1,
      name: "Release manager",
      description: "Plans releases",
      avatar: null,
      setupInstructions: "Ask which repositories to watch.",
    }),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.request).toEqual({
    name: "Release manager",
    description: "Plans releases",
    avatar: null,
    instructions: "Ask which repositories to watch.",
  });
  expect(parseAgentFile("not json")).toEqual({
    ok: false,
    error: "This file isn't an agent. Choose an .agent.json or .bot.json file.",
  });
  expect(parseAgentFile("{}").ok).toBe(false);
});

test("duplicate names are found case-insensitively and named once", () => {
  expect(
    duplicateAgentNames([
      { name: "Data team" },
      { name: "data TEAM " },
      { name: "Release" },
      { name: "Data team" },
    ]),
  ).toEqual(["Data team"]);
  expect(duplicateNamesText(["Data team"])).toBe(
    "More than one agent is called “Data team”. Rename one so people can tell them apart.",
  );
  expect(duplicateNamesText(["A", "B", "C"])).toContain("“A”, “B” and “C”");
  expect(agentErrorCode({ details: { code: "agent_version_conflict" } })).toBe(
    "agent_version_conflict",
  );
  expect(agentErrorCode(new Error("x"))).toBeNull();
});

test("?agent= starts a chat with an agent and ?botTemplateId= links still do", () => {
  const agent = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
  const template = "bbbbbbbb-bbbb-4bbb-8bbb-000000000002";
  expect(parseComposerLaunchSearch({ agent })).toEqual({ agent });
  expect(parseComposerLaunchSearch({ agent: "not-an-id" })).toEqual({});
  expect(composerLaunchAgentId(parseComposerLaunchSearch({ botTemplateId: template }))).toBe(
    template,
  );
  // Both: the newer parameter wins.
  expect(composerLaunchAgentId(parseComposerLaunchSearch({ agent, botTemplateId: template }))).toBe(
    agent,
  );
});

test("a chat knows its agent and where it started", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
  const other = "aaaaaaaa-aaaa-4aaa-8aaa-000000000002";
  expect(sessionAgentRef({ agentId: id, metadata: {} })).toEqual({ id, name: null });
  const slack = { agentId: id, metadata: { slackAgent: { id, name: "Data team" } } };
  expect(sessionAgentRef(slack)).toEqual({ id, name: "Data team" });
  // Only agentId names the agent: metadata alone, or about another agent, does not.
  expect(sessionAgentRef({ ...slack, agentId: null })).toBeNull();
  expect(sessionAgentRef({ ...slack, agentId: other })).toEqual({ id: other, name: null });
  expect(sessionAgentRef({ metadata: {} })).toBeNull();
  expect(
    sessionAgentSourceLine({
      ...slack,
      createdBy: { kind: "subject", subjectId: "u", label: "Kari" },
    } as never),
  ).toBe("Started in Slack by Kari");
  expect(sessionAgentSourceLine({ ...slack, createdBy: null } as never)).toBe("Started in Slack");
  expect(sessionAgentSourceLine({ ...slack, agentId: null, createdBy: null } as never)).toBeNull();
  expect(sessionAgentSourceLine({ metadata: {}, createdBy: null } as never)).toBeNull();
});

test("the form sends only what changed, at the version it opened", () => {
  const agent = makeAgent({ version: 4, instructions: "Old" });
  expect(
    agentChanges(agent, {
      name: agent.name,
      description: agent.description,
      avatar: null,
      instructions: "New ",
      memoryEnabled: true,
      visibility: "workspace",
      repositories: [],
    }),
  ).toEqual({ expectedVersion: 4, instructions: "New", memoryEnabled: true });
});

test("the form saves a repository re-added through a reinstalled GitHub App", () => {
  const held = {
    githubRepositoryId: 1,
    githubInstallationId: 9,
    fullName: "acme/api",
    defaultBranch: "main",
  };
  const agent = makeAgent({ version: 3, repositories: [held] });
  const values = (repositories: (typeof held)[]) => ({
    name: agent.name,
    description: agent.description,
    avatar: agent.avatar,
    instructions: agent.instructions,
    memoryEnabled: agent.memory.enabled,
    visibility: agent.visibility,
    repositories,
  });
  expect(agentChanges(agent, values([held]))).toEqual({ expectedVersion: 3 });
  expect(agentChanges(agent, values([{ ...held, githubInstallationId: 12 }]))).toEqual({
    expectedVersion: 3,
    repositories: [
      { githubRepositoryId: 1, githubInstallationId: 12, fullName: "acme/api", enabled: true },
    ],
  });
});

test("the form saves a repository that was off, removed and chosen again, as on", () => {
  const off = {
    githubRepositoryId: 1,
    githubInstallationId: 9,
    fullName: "acme/api",
    defaultBranch: "main",
    enabled: false,
  };
  const agent = makeAgent({ version: 3, repositories: [off] });
  const values = (repositories: AgentRepository[]) => ({
    name: agent.name,
    description: agent.description,
    avatar: agent.avatar,
    instructions: agent.instructions,
    memoryEnabled: agent.memory.enabled,
    visibility: agent.visibility,
    repositories,
  });
  // Kept as it is: nothing to save.
  expect(agentChanges(agent, values([off]))).toEqual({ expectedVersion: 3 });
  // Chosen again from the picker, which gives it no `enabled`: on.
  const { enabled: _enabled, ...chosenAgain } = off;
  expect(agentChanges(agent, values([chosenAgain]))).toEqual({
    expectedVersion: 3,
    repositories: [
      { githubRepositoryId: 1, githubInstallationId: 9, fullName: "acme/api", enabled: true },
    ],
  });
});

test("saving an agent whose Memory has no collection yet sends Memory again, so it is set up", () => {
  const values = (agent: ReturnType<typeof makeAgent>) => ({
    name: agent.name,
    description: agent.description,
    avatar: agent.avatar,
    instructions: agent.instructions,
    memoryEnabled: true,
    visibility: agent.visibility,
    repositories: agent.repositories,
  });
  const missing = makeAgent({
    version: 2,
    memory: { enabled: true, collectionId: null, scope: "workspace", reviewFirst: false },
  });
  expect(agentChanges(missing, values(missing))).toEqual({
    expectedVersion: 2,
    memoryEnabled: true,
  });
  const ready = makeAgent({
    version: 2,
    memory: {
      enabled: true,
      collectionId: "eeeeeeee-eeee-4eee-8eee-000000000001",
      scope: "workspace",
      reviewFirst: false,
    },
  });
  expect(agentChanges(ready, values(ready))).toEqual({ expectedVersion: 2 });
});

// --- Agents page ---------------------------------------------------------------

test("the Agents page lists agents, marks Only me ones, and shows the moved-here notes", async () => {
  const client = fakeAgentsClient([
    makeAgent({ name: "Data team", origin: "slack_agent", slack: [slackAvailability()] }),
    makeAgent({ name: "Release manager", origin: "bot_template", visibility: "private" }),
    makeAgent({ name: "release manager", origin: "app" }),
  ]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("h1")?.textContent).toBe("Agents");
  expect(container.textContent).toContain(BOT_TEMPLATES_MOVED);
  expect(container.textContent).toContain(SLACK_AGENTS_MOVED);
  expect(container.textContent).toContain("More than one agent is called “Release manager”.");
  // Every shared agent is in Slack: no per-agent Slack badge, only Only me.
  const badges = [...container.querySelectorAll('[data-slot="meta-chip"]')].map(
    (chip) => chip.textContent,
  );
  expect(badges).toEqual(["Only me"]);
  // Dismissed notes stay dismissed.
  const dismiss = [...container.querySelectorAll<HTMLButtonElement>("button")].filter(
    (element) => element.getAttribute("aria-label") === "Dismiss",
  );
  expect(dismiss).toHaveLength(2);
  await act(async () => dismiss[0]!.click());
  expect(container.textContent).not.toContain(BOT_TEMPLATES_MOVED);
  expect(window.localStorage.getItem("opengeni.notice.agents.botTemplatesMoved")).toBe("dismissed");
});

test("Yours asks for the reader's own agents and New agent opens its setup page", async () => {
  const client = fakeAgentsClient([makeAgent({ name: "Mine" })], { yours: () => false });
  let path = "";
  const container = await render(
    <AgentsTestHost context={canCreate(client)} onLocation={(location) => (path = location.href)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const yours = [...container.querySelectorAll<HTMLElement>("[role='radio'], button")].find(
    (element) => element.textContent?.trim() === "Yours",
  )!;
  await act(async () => yours.click());
  await flush();
  expect(client.calls).toContainEqual(["listAgents", WORKSPACE_ID, { filter: "yours" }]);
  expect(container.textContent).toContain("You haven't made an agent here yet.");
  // The heading and the filter stay put whichever list shows.
  expect(container.querySelector("h1")?.textContent).toBe("Agents");
  await act(async () => button(container, "New agent").click());
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/agents/setup`);
});

test("switching to Yours keeps the filter and New agent in place while it loads", async () => {
  const client = fakeAgentsClient([makeAgent({ name: "Mine" })]);
  const listAgents = client.listAgents.bind(client);
  let release: () => void = () => undefined;
  client.listAgents = async (workspaceId: string, request: { filter?: string } = {}) => {
    if (request.filter === "yours") await new Promise<void>((resolve) => (release = resolve));
    return listAgents(workspaceId, request);
  };
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await flush();
  const option = (label: string) =>
    [...container.querySelectorAll<HTMLElement>("[role='radio'], button")].find(
      (element) => element.textContent?.trim() === label,
    );
  const yours = option("Yours")!;
  await act(async () => yours.focus());
  await act(async () => yours.click());
  await flush();
  // The Yours request is still pending: the same control is mounted and focused.
  expect(option("Yours")).toBe(yours);
  expect(yours.isConnected).toBe(true);
  expect(document.activeElement).toBe(yours);
  expect(button(container, "New agent")).toBeTruthy();
  await act(async () => release());
  await flush();
  expect(container.textContent).toContain("Mine");
  expect(option("Yours")).toBe(yours);
});

test("without sessions:create the Agents page offers no way to add one", async () => {
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([makeAgent({ name: "Theirs" })]))}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await flush();
  expect(container.textContent).toContain("Theirs");
  expect(container.querySelector("[data-new-agent]")).toBeNull();
  expect(container.querySelector("[aria-label='More ways to add an agent']")).toBeNull();
});

// --- Agent page ----------------------------------------------------------------

function slackAvailability() {
  return {
    connectionId: "cccccccc-cccc-4ccc-8ccc-000000000001",
    slackTeamId: "T1",
    slackTeamName: "Acme",
    handle: "data-team",
    open: false,
    enabledBySubjectId: "user-me",
    version: 1,
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:00:00.000Z",
  };
}

test("the agent page is a job card; its setup sections are one click away in Settings", async () => {
  const agent = makeAgent({
    name: "Data team",
    instructions: "Answer metric questions from the dashboards.",
  });
  const client = fakeAgentsClient([agent], {
    chats: [
      {
        sessionId: "dddddddd-dddd-4ddd-8ddd-000000000001",
        title: "Weekly signups",
        visibility: "workspace",
        createdBySubjectId: "user-kari",
        source: "slack",
        slack: {
          connectionId: "cccccccc-cccc-4ccc-8ccc-000000000001",
          channelId: "C1",
          threadTs: "1.2",
          initiatingSlackUserId: "U1",
        },
        createdAt: "2026-10-30T09:00:00.000Z",
        updatedAt: "2026-10-30T09:00:00.000Z",
      },
    ],
  });
  let path = "";
  let slot: { agent: { id: string } } | null = null;
  const card = await render(
    <AgentsTestHost context={appContext(client)} onLocation={(location) => (path = location.href)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(card.querySelector("h1")?.textContent).toBe("Data team");
  for (const text of ["When it works", "Recent work", "Weekly signups"]) {
    expect(card.textContent).toContain(text);
  }
  // One column: no side card. Who can use it and its setup sections live in
  // Settings, one click away.
  for (const text of [
    "People in Platform",
    "Learn from chats",
    "Can use",
    "Delete agent",
    "First message",
  ]) {
    expect(card.textContent).not.toContain(text);
  }
  expect(card.querySelector("[data-agent-chat-source='slack']")).not.toBeNull();
  await act(async () => button(card, "Chat").click());
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/sessions?agent=${agent.id}`);
  await act(async () => card.querySelector<HTMLButtonElement>("[data-agent-settings]")!.click());
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/agents/${agent.id}/settings`);
  await act(async () => mounted!.unmount());
  mounted = null;

  const container = await render(
    <AgentsTestHost context={appContext(client)} onLocation={(location) => (path = location.href)}>
      <AgentSettingsPage
        workspaceId={WORKSPACE_ID}
        agentId={agent.id}
        renderSlack={(props) => {
          slot = props;
          return <p>Slack part</p>;
        }}
      />
    </AgentsTestHost>,
  );
  for (const text of [
    "Answer metric questions from the dashboards.",
    "Learn from chats",
    "People in Platform",
    "Can use",
    "Skills",
    "Slack part",
    "Delete agent",
  ]) {
    expect(container.textContent).toContain(text);
  }
  expect(slot!.agent.id).toBe(agent.id);
  // Memory saves at the version the page read.
  const memory = container.querySelector<HTMLButtonElement>(
    "[role='switch'][aria-label='Learn from chats']",
  )!;
  await act(async () => memory.click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, memoryEnabled: true },
  ]);
});

test("readers who can't edit see no Edit or Delete, and Memory is read-only", async () => {
  const agent = makeAgent({
    viewer: { canEdit: false, canManageSlack: false, canOpenInSlack: false },
  });
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(container.textContent).not.toContain("Delete agent");
  expect(
    [...container.querySelectorAll("button")].some((el) => el.textContent?.trim() === "Edit"),
  ).toBe(false);
  const memory = container.querySelector("[role='switch'][aria-label='Learn from chats']");
  expect(memory?.getAttribute("aria-disabled")).toBe("true");
});

const catalogModel = (id: string, label: string, efforts: string[] = []) => ({
  id,
  label,
  provider: "codex",
  providerLabel: "codex",
  source: "codex",
  api: "responses",
  cost: "subscription",
  credentialReadiness: { status: "ready" },
  availability: { selectable: true, reason: null },
  ...(efforts.length > 0
    ? { capabilities: { reasoning: { efforts, defaultEffort: efforts[0], runnable: true } } }
    : {}),
});

/** Opens the agent's model picker, the composer's, and finds its choices. */
async function openAgentModel(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    "[data-agent-model] button[aria-haspopup='dialog']",
  )!;
  // It stays open after a choice, so the level can be chosen next.
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await act(async () => trigger.click());
    await flush();
  }
  return {
    trigger,
    choice: (id: string) =>
      document.querySelector<HTMLButtonElement>(`[data-testid="model-picker-choice-${id}"]`)!,
    level: (label: string) =>
      document.querySelector<HTMLButtonElement>(`[role='radio'][aria-label='${label}']`)!,
  };
}

test("Model: the composer's picker, following the workspace default until the agent has its own model or level", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [
        catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
        catalogModel("codex/luna", "GPT Luna", ["low", "medium", "high"]),
      ],
      defaultSelection: { model: "codex/luna", reasoningEffort: "low", source: "subscription" },
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const row = () => container.querySelector<HTMLElement>("[data-agent-model]")!;
  expect(row().textContent).toContain("Workspace default");
  // "Model" is said once: the section's title, with no row repeating it, and
  // no separate Reasoning select: the level is chosen in the picker.
  const section = row().closest("section")!;
  expect(section.querySelector("h2, h3")?.textContent).toBe("Model");
  expect(section.textContent).toContain("For its chats and automations");
  expect(section.querySelectorAll("[data-slot='setting-row']").length).toBe(0);
  expect(section.querySelector("[role='combobox']")).toBeNull();

  let picker = await openAgentModel(container);
  // "Workspace default" comes first, names what it resolves to, and is checked.
  const inherit = picker.choice("inherit");
  expect(document.querySelector('[data-testid^="model-picker-choice-"]')).toBe(inherit);
  expect(inherit.textContent).toContain("GPT Luna");
  expect(inherit.querySelector("[aria-label='Selected']")).not.toBeNull();
  // A level of its own, still on the workspace default model.
  await act(async () => picker.level("High").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, reasoningEffort: "high" },
  ]);
  // Its own model: one save, and the level it chose stays with it.
  picker = await openAgentModel(container);
  await act(async () => picker.choice("codex/sol").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 2, model: "codex/sol", reasoningEffort: "high" },
  ]);
  expect(row().textContent).toContain("GPT Sol");
  // Back to the workspace default: its model and its level.
  picker = await openAgentModel(container);
  await act(async () => picker.choice("inherit").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 3, model: null, reasoningEffort: null },
  ]);
  expect(row().textContent).toContain("Workspace default");
});

test("Model: choosing the default's own model makes it the agent's, and its level keeps following", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [
        catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
        catalogModel("codex/luna", "GPT Luna", ["low", "medium", "high"]),
      ],
      defaultSelection: { model: "codex/luna", reasoningEffort: "low", source: "subscription" },
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  // The workspace default's own model, chosen outright, becomes the agent's.
  await act(async () => picker.choice("codex/luna").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, model: "codex/luna" },
  ]);
});

test("Model: Default thinking clears only the level and keeps the agent's model", async () => {
  const agent = makeAgent({ model: "codex/sol", reasoningEffort: "high" });
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [
        catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
        catalogModel("codex/luna", "GPT Luna", ["low", "medium", "high"]),
      ],
      defaultSelection: { model: "codex/luna", reasoningEffort: "low", source: "subscription" },
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  expect(picker.level("Default").getAttribute("aria-checked")).toBe("false");
  await act(async () => picker.level("Default").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, reasoningEffort: null },
  ]);
});

test("Model: clicking the agent's own model row keeps a level that follows the default", async () => {
  const agent = makeAgent({ model: "codex/sol", reasoningEffort: null });
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [catalogModel("codex/sol", "GPT Sol", ["medium", "high"])],
      defaultSelection: { model: "codex/sol", reasoningEffort: "medium", source: "subscription" },
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  await act(async () => picker.choice("codex/sol").click());
  await flush();
  expect(client.calls.filter(([name]) => name === "updateAgent")).toEqual([]);
});

test("Model: switching to a model without levels saves no level", async () => {
  const agent = makeAgent({ model: "codex/sol", reasoningEffort: "high" });
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [
        catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
        catalogModel("codex/plain", "Plain"),
      ],
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  await act(async () => picker.choice("codex/plain").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, model: "codex/plain", reasoningEffort: null },
  ]);
});

test("Model: one save rule for agent Settings and the console editor", () => {
  const rows = [
    catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
    catalogModel("codex/plain", "Plain"),
  ].map((catalog) => ({ id: catalog.id, label: catalog.label, catalog })) as unknown as Parameters<
    typeof agentModelChange
  >[0];
  const following = { model: "codex/sol", reasoningEffort: null };
  const pinned = { model: "codex/sol", reasoningEffort: "high" as const };
  // The current model's own row: nothing changes.
  expect(agentModelChange(rows, following, "codex/sol", "medium")).toBeNull();
  expect(agentModelChange(rows, pinned, "codex/sol", "high")).toBeNull();
  // Another model keeps a level that follows the default.
  expect(agentModelChange(rows, following, "codex/plain", "medium")).toEqual({
    model: "codex/plain",
  });
  // A pinned level moves with it, unless the new model has no levels.
  expect(
    agentModelChange(rows, { model: null, reasoningEffort: "high" }, "codex/sol", "high"),
  ).toEqual({ model: "codex/sol", reasoningEffort: "high" });
  expect(agentModelChange(rows, pinned, "codex/plain", "high")).toEqual({
    model: "codex/plain",
    reasoningEffort: null,
  });
  // A level alone: saved when it differs from the saved one, even the default's.
  expect(agentModelChange(rows, following, null, "medium")).toEqual({ reasoningEffort: "medium" });
  expect(agentModelChange(rows, pinned, null, "high")).toBeNull();
});

test("Model: pinning the level the default already uses saves it", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [catalogModel("codex/luna", "GPT Luna", ["low", "medium", "high"])],
      defaultSelection: { model: "codex/luna", reasoningEffort: "low", source: "subscription" },
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  expect(picker.level("Default").getAttribute("aria-checked")).toBe("true");
  await act(async () => picker.level("Low").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, reasoningEffort: "low" },
  ]);
});

test("Model: Default thinking still clears a level when its model is listed but unavailable", async () => {
  const agent = makeAgent({ model: "codex/sol", reasoningEffort: "high" });
  const client = fakeAgentsClient([agent], {
    modelCatalog: {
      models: [
        {
          ...catalogModel("codex/sol", "GPT Sol", ["medium", "high"]),
          availability: { selectable: false, reason: "Blocked by workspace policy" },
        },
        catalogModel("codex/luna", "GPT Luna", ["low", "medium", "high"]),
      ],
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const picker = await openAgentModel(container);
  // Its levels can't be chosen; Default can.
  expect(picker.level("High").disabled).toBe(true);
  expect(picker.level("Default").disabled).toBe(false);
  await act(async () => picker.level("Default").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, reasoningEffort: null },
  ]);
});

test("Model: a reasoning level the model doesn't offer says what is used", async () => {
  const agent = makeAgent({ model: "codex/sol", reasoningEffort: "max" });
  const container = await render(
    <AgentsTestHost
      context={appContext(
        fakeAgentsClient([agent], {
          modelCatalog: { models: [catalogModel("codex/sol", "GPT Sol", ["medium", "high"])] },
        }),
      )}
    >
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const section = container.querySelector<HTMLElement>("[data-agent-model]")!.closest("section")!;
  expect(section.textContent).toContain("GPT Sol doesn't offer Max, so it uses High.");
  const picker = await openAgentModel(container);
  expect(picker.level("High").getAttribute("aria-checked")).toBe("true");
});

test("Model: read-only for someone who can't edit; a model the workspace dropped says so", async () => {
  const agent = makeAgent({
    model: "codex/gone",
    viewer: { canEdit: false, canManage: false, canManageSlack: false, canOpenInSlack: false },
  });
  const container = await render(
    <AgentsTestHost
      context={appContext(
        fakeAgentsClient([agent], {
          modelCatalog: { models: [catalogModel("codex/luna", "GPT Luna")] },
        }),
      )}
    >
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const row = container.querySelector<HTMLElement>("[data-agent-model]")!;
  expect(row.textContent).toContain("Gone");
  expect(row.closest("section")?.textContent).toContain("doesn't offer this model now");
  // The reason is in the text, so phones show it too.
  expect(row.closest("section")?.textContent).toContain(
    "Only people who can edit this agent can change this.",
  );
  expect(row.querySelector("button[aria-haspopup='dialog']")?.hasAttribute("disabled")).toBe(true);
});

test("Who can edit: its creator changes it; an editor who can't manage sees it read-only", async () => {
  const agent = makeAgent({ editAccess: "everyone" });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const row = container.querySelector<HTMLElement>("[data-agent-edit-access]")!;
  expect(row.textContent).toContain("Who can edit");
  expect(row.textContent).toContain("Everyone in workspace");
  const offered = await chooseFrom(row, "Everyone in workspace", "Creator and admins");
  expect(offered).toEqual(["Creator and admins", "Everyone in workspace"]);
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, editAccess: "creator_and_admins" },
  ]);
  await act(async () => mounted!.unmount());
  mounted = null;

  const editor = makeAgent({
    editAccess: "everyone",
    viewer: { canEdit: true, canManage: false, canManageSlack: false, canOpenInSlack: false },
  });
  const other = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([editor]))}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={editor.id} />
    </AgentsTestHost>,
  );
  const locked = other.querySelector<HTMLElement>("[data-agent-edit-access] [role='combobox']");
  expect(locked?.hasAttribute("disabled") || locked?.getAttribute("aria-disabled") === "true").toBe(
    true,
  );
  expect(other.textContent).not.toContain("Delete agent");
});

test("Settings: name and description change in place; Cancel drops it, Save keeps it, a failed save keeps the text", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  // One way to edit: no separate form behind a top pencil; Export stays.
  expect(container.querySelector("[data-agent-edit]")).toBeNull();
  expect(button(container, "Export")).toBeTruthy();
  const identity = () => container.querySelector<HTMLElement>("[data-agent-identity]")!;
  // Quiet inline actions: the icon's pencil badge shows only on hover or focus.
  const badge = button(identity(), "Change icon").querySelector(
    "span[aria-hidden='true']:last-child",
  );
  expect(badge?.className).toContain("opacity-0");
  expect(badge?.className).toContain("group-hover/avatar:opacity-100");
  const nameInput = () =>
    identity().querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  expect(identity().textContent).toContain("Release manager");
  expect(identity().textContent).toContain("Plans and checks our weekly releases");

  // Cancel drops what was typed.
  await act(async () => button(identity(), "Edit name and description").click());
  await act(async () => setValue(nameInput(), "Release desk"));
  await act(async () => button(identity(), "Cancel").click());
  expect(identity().querySelector("input")).toBeNull();
  expect(identity().textContent).toContain("Release manager");
  await act(async () => button(identity(), "Edit name and description").click());
  expect(nameInput().value).toBe("Release manager");

  // A failed save keeps the text and stays open.
  const update = client.updateAgent.bind(client);
  client.updateAgent = async () => {
    throw new Error("Network down");
  };
  await act(async () => setValue(nameInput(), "Release desk"));
  await act(async () => button(identity(), "Save").click());
  await flush();
  expect(nameInput().value).toBe("Release desk");

  // Save keeps it and goes back to reading.
  client.updateAgent = update;
  await act(async () => button(identity(), "Save").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, name: "Release desk" },
  ]);
  expect(identity().querySelector("input")).toBeNull();
  expect(identity().querySelector("h2")?.textContent).toBe("Release desk");
});

test("Settings: Instructions Cancel drops the text; Who can use it is chosen in place", async () => {
  const agent = makeAgent({ instructions: "Check the open pull requests." });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const area = () =>
    container.querySelector<HTMLTextAreaElement>("[data-agent-instructions-editor] textarea")!;
  await act(async () => button(container, "Edit instructions").click());
  await act(async () => setValue(area(), "Something else"));
  await act(async () => button(container, "Cancel").click());
  expect(area()).toBeNull();
  expect(container.textContent).toContain("Check the open pull requests.");
  await act(async () => button(container, "Edit instructions").click());
  expect(area().value).toBe("Check the open pull requests.");
  await act(async () => button(container, "Cancel").click());
  expect(client.calls.some(([method]) => method === "updateAgent")).toBe(false);

  const choice = container.querySelector<HTMLElement>("[data-agent-visibility]")!;
  await act(async () => button(choice, "Only me").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, visibility: "private" },
  ]);
});

test("an Only me agent has no Who can edit", async () => {
  const agent = makeAgent({ visibility: "private", ownerSubjectId: "user-kari" });
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-agent-edit-access]")).toBeNull();
});

test("Settings: focus goes back to the pencil after Cancel and after Save", async () => {
  const agent = makeAgent({ instructions: "Check the open pull requests." });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Edit instructions").click());
  await act(async () => button(container, "Cancel").click());
  expect(document.activeElement).toBe(button(container, "Edit instructions"));

  const identity = () => container.querySelector<HTMLElement>("[data-agent-identity]")!;
  await act(async () => button(identity(), "Edit name and description").click());
  await act(async () =>
    setValue(identity().querySelector<HTMLInputElement>("input")!, "Release desk"),
  );
  await act(async () => button(identity(), "Save").click());
  await flush();
  expect(document.activeElement).toBe(button(identity(), "Edit name and description"));
});

test("Settings: the fields can't change while their save is on its way", async () => {
  const agent = makeAgent({ instructions: "Check the open pull requests." });
  const client = fakeAgentsClient([agent]);
  let finish: (() => void) | undefined;
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      finish = () => void update(...args).then(resolve, reject);
    });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Edit instructions").click());
  const area = container.querySelector<HTMLTextAreaElement>(
    "[data-agent-instructions-editor] textarea",
  )!;
  await act(async () => setValue(area, "Something else"));
  await act(async () => button(container, "Save").click());
  expect(area.readOnly).toBe(true);
  await act(async () => finish?.());
  await flush();
  expect(container.textContent).toContain("Something else");

  const identity = () => container.querySelector<HTMLElement>("[data-agent-identity]")!;
  await act(async () => button(identity(), "Edit name and description").click());
  await act(async () =>
    setValue(identity().querySelector<HTMLInputElement>("input")!, "Release desk"),
  );
  await act(async () => button(identity(), "Save").click());
  for (const input of identity().querySelectorAll<HTMLInputElement>("input"))
    expect(input.readOnly).toBe(true);
  await act(async () => finish?.());
  await flush();
});

test("Settings: Instructions say what the form says, and too-long text is refused before saving", async () => {
  const long = "x".repeat(AGENT_INSTRUCTIONS_MAX_LENGTH + 5);
  const agent = makeAgent({ instructions: long });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Edit instructions").click());
  const hint = () => container.querySelector<HTMLElement>("[data-agent-instructions-hint]");
  const area = () =>
    container.querySelector<HTMLTextAreaElement>("[data-agent-instructions-editor] textarea")!;
  // Saved over the limit: it says so, with the count, and nothing is cut off.
  expect(hint()?.dataset.agentInstructionsHint).toBe("over-limit");
  expect(area().hasAttribute("maxlength")).toBe(false);
  expect(container.textContent).toContain(
    `${(AGENT_INSTRUCTIONS_MAX_LENGTH + 5).toLocaleString("en-US")} / `,
  );
  await act(async () => setValue(area(), `${long}y`));
  await act(async () => button(container, "Save").click());
  await flush();
  expect(hint()?.dataset.agentInstructionsHint).toBe("error");
  expect(hint()?.textContent).toContain("Shorten it to");
  expect(client.calls.some(([method]) => method === "updateAgent")).toBe(false);
});

test("Settings: the icon saves when its picker closes, and only if it changed", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const escape = () =>
    act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
  const updates = () => client.calls.filter(([method]) => method === "updateAgent");
  // Opened and closed unchanged: nothing is saved.
  await act(async () => button(container, "Change icon").click());
  await flush();
  await escape();
  await flush();
  expect(document.querySelector("[role='dialog'][aria-label='Icon']")).toBeNull();
  expect(updates()).toHaveLength(0);
  // Another colour: one save when it closes.
  await act(async () => button(container, "Change icon").click());
  await flush();
  const picker = document.querySelector<HTMLElement>("[role='dialog'][aria-label='Icon']")!;
  const colour = [
    ...picker.querySelectorAll<HTMLElement>(
      "[role='radiogroup'][aria-label='Colour'] [role='radio']",
    ),
  ].find((radio) => radio.getAttribute("aria-checked") !== "true")!;
  await act(async () => colour.click());
  await escape();
  await flush();
  expect(updates()).toHaveLength(1);
  expect(updates()[0]![3]).toMatchObject({ expectedVersion: 1 });
  expect((updates()[0]![3] as { avatar?: unknown }).avatar).toBeTruthy();
});

test("Settings: a name Save waits for an icon save, then saves against its version", async () => {
  const agent = makeAgent();
  const client = fakeAgentsClient([agent]);
  let finish: (() => void) | undefined;
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      finish = () => void update(...args).then(resolve, reject);
    });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const identity = () => container.querySelector<HTMLElement>("[data-agent-identity]")!;
  await act(async () => button(identity(), "Edit name and description").click());
  await act(async () =>
    setValue(identity().querySelector<HTMLInputElement>("input")!, "Release desk"),
  );
  // The icon changes while the name editor is open; its save is on its way.
  await act(async () => button(container, "Change icon").click());
  await flush();
  const picker = document.querySelector<HTMLElement>("[role='dialog'][aria-label='Icon']")!;
  const colour = [
    ...picker.querySelectorAll<HTMLElement>(
      "[role='radiogroup'][aria-label='Colour'] [role='radio']",
    ),
  ].find((radio) => radio.getAttribute("aria-checked") !== "true")!;
  await act(async () => colour.click());
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await flush();
  const updates = () => client.calls.filter(([method]) => method === "updateAgent");
  expect(button(identity(), "Save").disabled).toBe(true);
  await act(async () => finish?.());
  await flush();
  expect(updates()).toHaveLength(1);
  expect(button(identity(), "Save").disabled).toBe(false);
  await act(async () => button(identity(), "Save").click());
  await act(async () => finish?.());
  await flush();
  expect(updates()).toHaveLength(2);
  expect(updates()[1]![3]).toMatchObject({ expectedVersion: 2, name: "Release desk" });
});

test("Settings: saves from different parts run one after another, each against the newest version", async () => {
  const agent = makeAgent({ instructions: "Check the open pull requests." });
  const client = fakeAgentsClient([agent]);
  let finish: (() => void) | undefined;
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      finish = () => void update(...args).then(resolve, reject);
    });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const editor = () => container.querySelector<HTMLElement>("[data-agent-instructions-editor]")!;
  await act(async () => button(container, "Edit instructions").click());
  await act(async () => setValue(editor().querySelector("textarea")!, "Something else"));
  await act(async () => button(container, "Change icon").click());
  await flush();
  const picker = document.querySelector<HTMLElement>("[role='dialog'][aria-label='Icon']")!;
  const colour = [
    ...picker.querySelectorAll<HTMLElement>(
      "[role='radiogroup'][aria-label='Colour'] [role='radio']",
    ),
  ].find((radio) => radio.getAttribute("aria-checked") !== "true")!;
  await act(async () => colour.click());
  await act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  await flush();
  const updates = () => client.calls.filter(([method]) => method === "updateAgent");
  // Saved while the icon is still on its way: it waits for it, not fails.
  await act(async () => button(editor(), "Save").click());
  await flush();
  await act(async () => finish?.());
  await flush();
  expect(updates()).toHaveLength(1);
  await act(async () => finish?.());
  await flush();
  expect(updates()).toHaveLength(2);
  expect(updates()[1]![3]).toMatchObject({ expectedVersion: 2, instructions: "Something else" });
  expect(container.textContent).toContain("Something else");
});

test("Settings: Memory switched while Instructions save waits its turn, at the newer version", async () => {
  const agent = makeAgent({ instructions: "Check the open pull requests." });
  const client = fakeAgentsClient([agent]);
  const pending: (() => void)[] = [];
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      pending.push(() => void update(...args).then(resolve, reject));
    });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Edit instructions").click());
  await act(async () =>
    setValue(
      container.querySelector<HTMLTextAreaElement>("[data-agent-instructions-editor] textarea")!,
      "Something else",
    ),
  );
  await act(async () => button(container, "Save").click());
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>("[role='switch'][aria-label='Learn from chats']")!
      .click(),
  );
  await flush();
  // Only the first is sent; the second waits for its version.
  expect(pending).toHaveLength(1);
  await act(async () => pending.shift()!());
  await flush();
  expect(pending).toHaveLength(1);
  await act(async () => pending.shift()!());
  await flush();
  const updates = client.calls.filter(([method]) => method === "updateAgent");
  expect(updates.map((call) => call[3])).toEqual([
    { expectedVersion: 1, instructions: "Something else" },
    { expectedVersion: 2, memoryEnabled: true },
  ]);
});

test("one save queue per agent, shared across its pages: a save on the next page waits its turn", async () => {
  const first = makeAgent({ id: "agent-a", version: 1 });
  const other = makeAgent({ id: "agent-b", version: 7 });
  const client = fakeAgentsClient([first, other]);
  const pending: (() => void)[] = [];
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      pending.push(() => void update(...args).then(resolve, reject));
    });
  let save: ((change: { memoryEnabled: boolean }) => Promise<unknown>) | null = null;
  function Probe({ agent }: { agent: typeof first }) {
    save = useAgentSave(agent, WORKSPACE_ID);
    return null;
  }
  const page = (agent: typeof first) => (
    <AgentsTestHost context={appContext(client)}>
      <Probe key={agent.id + agent.version} agent={agent} />
    </AgentsTestHost>
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mounted = { unmount: () => root.unmount(), container };
  // Settings saves, then the agent page opens on the version it read: 1.
  await act(async () => root.render(page(first)));
  const firstSave = save!({ memoryEnabled: true });
  await act(async () => root.render(page({ ...first })));
  const secondSave = save!({ memoryEnabled: false });
  await flush();
  expect(pending).toHaveLength(1);
  await act(async () => pending.shift()!());
  await act(async () => void (await firstSave));
  await flush();
  await act(async () => pending.shift()!());
  await act(async () => void (await secondSave));
  // Another agent has its own queue and version.
  await act(async () => root.render(page(other)));
  const otherSave = save!({ memoryEnabled: true });
  await flush();
  await act(async () => pending.shift()!());
  await act(async () => void (await otherSave));
  const updates = client.calls.filter(([method]) => method === "updateAgent");
  expect(
    updates.map((call) => [call[2], (call[3] as { expectedVersion: number }).expectedVersion]),
  ).toEqual([
    ["agent-a", 1],
    ["agent-a", 2],
    ["agent-b", 7],
  ]);
});

test("Settings: Slack refusing the name says so at the name and keeps the text", async () => {
  const agent = makeAgent({ slack: [slackAvailability()] });
  const client = fakeAgentsClient([agent]);
  client.updateAgent = async () => {
    throw Object.assign(new Error("taken"), {
      details: { code: "agent_slack_name_taken" },
    });
  };
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const identity = () => container.querySelector<HTMLElement>("[data-agent-identity]")!;
  await act(async () => button(identity(), "Edit name and description").click());
  const name = () => identity().querySelector<HTMLInputElement>("input")!;
  await act(async () => setValue(name(), "Data team"));
  await act(async () => button(identity(), "Save").click());
  await flush();
  expect(name().value).toBe("Data team");
  expect(name().getAttribute("aria-invalid")).toBe("true");
});

test("Settings: Only me asks first while the agent is in Slack", async () => {
  const agent = makeAgent({ slack: [slackAvailability()] });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const choice = container.querySelector<HTMLElement>("[data-agent-visibility]")!;
  await act(async () => button(choice, "Only me").click());
  await flush();
  expect(client.calls.some(([method]) => method === "updateAgent")).toBe(false);
  expect(document.body.textContent).toContain("stops answering in Slack");
  await act(async () => button(document.body, "Make it Only me").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    { expectedVersion: 1, visibility: "private" },
  ]);
});

test("Settings: someone who can edit but not manage sees Who can use it locked", async () => {
  const agent = makeAgent({
    viewer: { canEdit: true, canManage: false, canManageSlack: false, canOpenInSlack: false },
  });
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const radios = [
    ...container.querySelectorAll<HTMLElement>("[data-agent-visibility] [role='radio']"),
  ];
  const others = radios.filter((radio) => radio.getAttribute("aria-checked") !== "true");
  expect(others.length).toBeGreaterThan(0);
  for (const radio of others)
    expect(radio.hasAttribute("disabled") || radio.getAttribute("aria-disabled") === "true").toBe(
      true,
    );
  // The pencils still show: they can edit what it does.
  expect(button(container, "Edit instructions")).toBeTruthy();
});

// --- Form ----------------------------------------------------------------------

test("Make this an agent starts from the chat's name and links the new agent to it", async () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-000000000009";
  const client = fakeAgentsClient([], {
    session: {
      title: "Release check",
      description: "Weekly release review",
      resources: [
        {
          kind: "repository",
          uri: "https://github.com/acme/api.git",
          ref: "main",
          provider: "github",
          githubRepositoryId: 1,
          githubInstallationId: 9,
        },
        // No longer shared with Opengeni on GitHub: left out, and said so.
        {
          kind: "repository",
          uri: "https://github.com/acme/gone.git",
          ref: "main",
          provider: "github",
          githubRepositoryId: 2,
          githubInstallationId: 9,
        },
        // Not GitHub through Opengeni's App: not the agent's.
        { kind: "repository", uri: "https://gitlab.com/acme/x.git", ref: "main" },
      ],
    },
  });
  let path = "";
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubCatalogReady: true,
        githubRepos: [
          {
            id: 1,
            installationId: 9,
            fullName: "acme/api",
            cloneUrl: "https://github.com/acme/api.git",
            defaultBranch: "main",
          },
        ],
      })}
      onLocation={(location) => (path = location.href)}
    >
      <NewAgentPage workspaceId={WORKSPACE_ID} sourceSessionId={sessionId} />
    </AgentsTestHost>,
  );
  await flush();
  expect(container.querySelector("h1")?.textContent).toBe("Make this an agent");
  expect(container.textContent).toContain("1 of the chat's repositories left out");
  expect(container.querySelector("[data-agent-repository-chip='acme/gone']")).toBeNull();
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  expect(name.value).toBe("Release check");
  const instructions = container.querySelectorAll<HTMLTextAreaElement>("textarea")[0]!;
  await act(async () => setValue(instructions, "x".repeat(8_001)));
  expect(container.textContent).toContain(INSTRUCTIONS_LONG_HINT);
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as Record<
    string,
    unknown
  >;
  expect(created).toMatchObject({
    name: "Release check",
    description: "Weekly release review",
    sourceSessionId: sessionId,
    visibility: "workspace",
    // Opengeni's own form makes it editable by the whole workspace.
    editAccess: "everyone",
    memoryEnabled: true,
    // The chat's GitHub repositories become the agent's.
    repositories: [{ githubRepositoryId: 1, githubInstallationId: 9, fullName: "acme/api" }],
  });
  expect(container.querySelector("[data-agent-repository-chip='acme/api']")).not.toBeNull();
  expect(path).toMatch(new RegExp(`/workspaces/${WORKSPACE_ID}/agents/[0-9a-f-]{36}$`));
});

test("Make this an agent keeps a repository the chat opened through Your GitHub, with the App's installation", async () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-000000000011";
  const client = fakeAgentsClient([], {
    session: {
      title: "Release check",
      resources: [
        {
          kind: "repository",
          uri: "https://github.com/acme/api.git",
          ref: "main",
          provider: "github",
          connectionType: "github_personal",
          repositoryId: "1",
        },
      ],
    },
  });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubCatalogReady: true,
        githubRepos: [
          {
            id: 1,
            installationId: 9,
            fullName: "acme/api",
            cloneUrl: "https://github.com/acme/api.git",
            defaultBranch: "main",
          },
        ],
      })}
    >
      <NewAgentPage workspaceId={WORKSPACE_ID} sourceSessionId={sessionId} />
    </AgentsTestHost>,
  );
  await flush();
  expect(container.querySelector("[data-agent-repository-chip='acme/api']")).not.toBeNull();
  expect(container.textContent).not.toContain("left out");
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as Record<
    string,
    unknown
  >;
  expect(created).toMatchObject({
    repositories: [{ githubRepositoryId: 1, githubInstallationId: 9, fullName: "acme/api" }],
  });
});

test("Make this an agent: a Your GitHub repository is left out, and counted, while the catalog can't load", async () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-000000000012";
  const client = fakeAgentsClient([], {
    session: {
      title: "Release check",
      resources: [
        {
          kind: "repository",
          uri: "https://github.com/acme/api.git",
          ref: "main",
          provider: "github",
          connectionType: "github_personal",
          repositoryId: "1",
        },
      ],
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client, { githubCatalogReady: false, githubRepos: [] })}>
      <NewAgentPage workspaceId={WORKSPACE_ID} sourceSessionId={sessionId} />
    </AgentsTestHost>,
  );
  await flush();
  expect(container.querySelector("[data-agent-repository-chip='acme/api']")).toBeNull();
  expect(container.textContent).toContain("1 of the chat's repositories left out");
});

test("a new agent with no repositories doesn't send them, so an older server still creates it", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Standup"));
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as Record<
    string,
    unknown
  >;
  expect(created).toBeDefined();
  expect("repositories" in created).toBe(false);
});

test("Make this an agent never sends more than 10 repositories, even before GitHub's list loads", async () => {
  const client = fakeAgentsClient([], {
    session: {
      title: "Monorepo sweep",
      resources: Array.from({ length: 12 }, (_, index) => ({
        kind: "repository",
        uri: `https://github.com/acme/r${index + 1}.git`,
        ref: "main",
        provider: "github",
        githubRepositoryId: index + 1,
        githubInstallationId: 9,
      })),
    },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client, { githubCatalogReady: false, githubRepos: [] })}>
      <NewAgentPage
        workspaceId={WORKSPACE_ID}
        sourceSessionId="dddddddd-dddd-4ddd-8ddd-000000000010"
      />
    </AgentsTestHost>,
  );
  await flush();
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as {
    repositories: unknown[];
  };
  expect(created.repositories).toHaveLength(10);
});

test("a new agent remembers by default, with a switch to turn Memory off", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const memory = container.querySelector<HTMLElement>(
    "[role='switch'][aria-label='Learn from chats']",
  );
  expect(memory?.getAttribute("aria-checked")).toBe("true");
  expect(container.querySelector("[role='checkbox']")).toBeNull();
  await act(async () => memory!.click());
  expect(memory?.getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("Each chat starts fresh.");
});

test("the icon picker of a new agent opens on the emoji choices and colours", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Change icon").click());
  await flush();
  const picker = document.querySelector<HTMLElement>("[role='dialog'][aria-label='Icon']")!;
  expect(picker).not.toBeNull();
  const emoji = [
    ...picker.querySelectorAll<HTMLButtonElement>("[aria-label='Suggested emoji'] button"),
  ];
  expect(emoji.length).toBeGreaterThan(0);
  expect(
    picker.querySelectorAll("[role='radiogroup'][aria-label='Colour'] [role='radio']").length,
  ).toBeGreaterThan(0);
  // Nothing is chosen until the person picks.
  expect(emoji.some((candidate) => candidate.getAttribute("aria-pressed") === "true")).toBe(false);
  await act(async () => emoji[1]!.click());
  expect(emoji[1]!.getAttribute("aria-pressed")).toBe("true");
});

test("browsing the icon picker's tabs and colours chooses nothing", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Change icon").click());
  await flush();
  const picker = document.querySelector<HTMLElement>("[role='dialog'][aria-label='Icon']")!;
  const tab = (label: string) =>
    [...picker.querySelectorAll<HTMLButtonElement>("[data-slot='segmented-control-item']")].find(
      (item) => item.textContent?.trim() === label,
    )!;
  await act(async () => tab("Icon").click());
  await flush();
  const icons = [...picker.querySelectorAll<HTMLButtonElement>("[aria-label='Icons'] button")];
  expect(icons.length).toBeGreaterThan(0);
  expect(icons.some((candidate) => candidate.getAttribute("aria-pressed") === "true")).toBe(false);
  const colours = [
    ...picker.querySelectorAll<HTMLButtonElement>("[aria-label='Colour'] [role='radio']"),
  ];
  await act(async () => colours[2]!.click());
  expect(colours[2]!.getAttribute("aria-checked")).toBe("true");
  await act(async () => tab("Letters").click());
  await flush();
  // Still no icon: the agent is created without one.
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Browser"));
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as
    | Record<string, unknown>
    | undefined;
  expect(created?.avatar ?? null).toBeNull();
});

test("a new agent starts with Instructions, asks before merging, and adds the triggers switched on", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client, { githubStatus: { status: "bound" } })}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const instructions = container.querySelector<HTMLTextAreaElement>("textarea")!;
  expect(instructions.value).toBe(NEW_AGENT_DEFAULT_INSTRUCTIONS);
  const rows = [...container.querySelectorAll<HTMLElement>("[data-agent-common-trigger]")];
  expect(rows.map((row) => row.getAttribute("data-agent-common-trigger"))).toEqual([
    "pull_request_opened",
    "mentioned_on_pull_request",
    "weekday_morning",
  ]);
  // Every trigger starts off.
  expect(
    rows.every(
      (row) => row.querySelector("[role='switch']")?.getAttribute("aria-checked") === "false",
    ),
  ).toBe(true);
  const weekday = rows[2]!.querySelector<HTMLElement>("[role='switch']")!;
  await act(async () => weekday.click());
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Standup"));
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as Record<
    string,
    any
  >;
  expect(created.instructions).toBe(NEW_AGENT_DEFAULT_INSTRUCTIONS);
  expect(created.toolPermissions).toEqual([...NEW_AGENT_DEFAULT_TOOL_PERMISSIONS]);
  const tasks = client.calls.filter((call) => call[0] === "createScheduledTask");
  expect(tasks).toHaveLength(1);
  expect((tasks[0]![2] as Record<string, any>).name).toBe("Standup: Every weekday morning");
});

test("without GitHub, a new agent offers only the weekday trigger", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client, { githubStatus: { status: "unbound" } })}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  expect(
    [...container.querySelectorAll("[data-agent-common-trigger]")].map((row) =>
      row.getAttribute("data-agent-common-trigger"),
    ),
  ).toEqual(["weekday_morning"]);
});

test("the ⋯ beside New agent offers Create manually, then Import from file", async () => {
  const client = fakeAgentsClient([makeAgent({ name: "Mine" })]);
  let path = "";
  const container = await render(
    <AgentsTestHost context={canCreate(client)} onLocation={(location) => (path = location.href)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await flush();
  const items = [...container.querySelectorAll<HTMLElement>("[role='menuitem']")];
  expect(items.map((item) => item.textContent)).toEqual(["Create manually", "Import from file"]);
  // Create with chat lives on New agent's page, not in this menu.
  expect(container.querySelector("[data-agent-create-with-chat]")).toBeNull();
  await act(async () => items[0]!.click());
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/agents/new`);
});

test("a common trigger switched on in the agent page is added at once; no weekday schedule for every agent", async () => {
  const agent = makeAgent({ name: "Standup" });
  const client = fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] });
  const container = await render(
    <AgentsTestHost context={appContext(client, { githubStatus: { status: "bound" } })}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-agent-common-trigger='weekday_morning']")).toBeNull();
  expect(container.textContent).not.toContain("Off until you choose where it listens");
  const row = container.querySelector<HTMLElement>(
    "[data-agent-common-trigger='pull_request_opened']",
  )!;
  await act(async () => row.querySelector<HTMLElement>("[role='switch']")!.click());
  await flush();
  expect(createdTask(client)?.events?.triggers?.[0]?.eventTypes).toContain("pull_request.opened");
  expect(container.querySelector("[data-agent-common-trigger='pull_request_opened']")).toBeNull();
  expect(container.querySelectorAll("[data-agent-trigger]").length).toBe(1);
});

test("a name is the only required field", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await act(async () => button(container, "Create agent").click());
  await flush();
  expect(container.textContent).toContain("Give it a name.");
  expect(client.calls.some((call) => call[0] === "createAgent")).toBe(false);
});

test("the count and the error measure the same text: outer spaces don't count", () => {
  const padded = `${"x".repeat(120)}   `;
  expect(lengthCount(padded, 120)).toBe("120 / 120");
  expect(lengthError(padded, 120)).toBeUndefined();
  expect(lengthCount("x".repeat(121), 120)).toBe("121 / 120");
  expect(lengthError("x".repeat(121), 120)).toBe("Shorten it to 120 characters. It has 121.");
});

test("an agent in Slack can be made Only me, and the form says it leaves Slack", async () => {
  const agent = makeAgent({ slack: [slackAvailability()] });
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <EditAgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("h1")?.textContent).toBe(`Edit ${agent.name}`);
  const onlyMe = [...container.querySelectorAll<HTMLElement>("[role='radio']")].find(
    (element) => element.textContent?.trim() === "Only me",
  );
  expect(onlyMe?.getAttribute("aria-disabled")).not.toBe("true");
  expect(onlyMe?.hasAttribute("disabled")).toBe(false);
  expect(container.textContent).not.toContain("stops answering in Slack");
  await act(async () => onlyMe!.click());
  expect(container.textContent).toContain(
    "Only me agents stay in the app, so it stops answering in Slack.",
  );
});

test("an agent's image icon shows in the form and is kept when saving other changes", async () => {
  const avatar = { kind: "image" as const, artifactId: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001" };
  const agent = makeAgent({ avatar });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <EditAgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const tile = container.querySelector<HTMLElement>("[aria-label='Change icon']")!;
  expect(tile.querySelector(".border-dashed")).toBeNull();
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Release desk"));
  await act(async () => button(container, "Save").click());
  await flush();
  const update = client.calls.find((call) => call[0] === "updateAgent")?.[3] as
    | Record<string, unknown>
    | undefined;
  expect(update).toMatchObject({ name: "Release desk" });
  expect(update && "avatar" in update).toBe(false);
});

// --- Composer chip -------------------------------------------------------------

test("the composer chip lists agents to chat with and Browse agents", async () => {
  const agents = [makeAgent({ name: "Data team" }), makeAgent({ name: "Release manager" })].map(
    kit.summary,
  );
  const picked: (string | null)[] = [];
  let browsed = 0;
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([]))}>
      <ComposerAgentChip
        workspaceId={WORKSPACE_ID}
        agents={agents}
        selection={null}
        disabled={false}
        onSelect={(id) => picked.push(id)}
        onBrowse={() => (browsed += 1)}
      />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-composer-agent]")?.getAttribute("aria-label")).toBe(
    "Chat with: Opengeni",
  );
  const items = [...container.querySelectorAll<HTMLButtonElement>("[role='menuitem']")];
  expect(
    items.map((item) => (item.querySelector(".truncate") ?? item).textContent?.trim()),
  ).toEqual(["Opengeni", "Data team", "Release manager", "Browse agents"]);
  await act(async () => items[1]!.click());
  await act(async () => items[3]!.click());
  expect(picked).toEqual([agents[0]!.id]);
  expect(browsed).toBe(1);
});

test("the chip names an agent that can't start a chat here, and Only me agents are off where Only me chats are", async () => {
  const shared = makeAgent({ name: "Data team" });
  const mine = makeAgent({ name: "Notes", visibility: "private" });
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([]))}>
      <ComposerAgentChip
        workspaceId={WORKSPACE_ID}
        agents={[shared, mine].map(kit.summary)}
        selection={{
          kind: "error",
          id: mine.id,
          name: "Notes",
          avatar: agentInitialsAvatar("Notes", mine.id),
          message: AGENT_ONLY_ME_UNAVAILABLE,
        }}
        disabled={false}
        onlyMeUnavailable
        onSelect={() => undefined}
        onBrowse={() => undefined}
      />
    </AgentsTestHost>,
  );
  const chip = container.querySelector("[data-composer-agent]")!;
  expect(chip.getAttribute("aria-label")).toBe("Chat with: Notes");
  expect(chip.getAttribute("title")).toBe(AGENT_ONLY_ME_UNAVAILABLE);
  const items = [...container.querySelectorAll<HTMLButtonElement>("[role='menuitem']")];
  const row = (name: string) => items.find((item) => item.textContent?.includes(name))!;
  expect(row("Notes").disabled).toBe(true);
  expect(row("Data team").disabled).toBe(false);
});

// --- New chat with an agent (the hooks the new-chat page uses) -----------------

type Visibility = "private" | "workspace";
type Harness = {
  state: ReturnType<typeof useComposerAgent>;
  message: string;
  visibility: Visibility;
  setAgentId: (id: string | undefined) => void;
  setMessage: (text: string) => void;
  setDraftLoading: (loading: boolean) => void;
  setKeepOnlyMe: (keep: boolean) => void;
};

function ComposerAgentHarness({
  api,
  agentId: initialAgentId,
  draftLoading: initialDraftLoading = false,
  canCreatePrivateChat = true,
}: {
  api: Partial<Harness>;
  agentId?: string | undefined;
  draftLoading?: boolean;
  canCreatePrivateChat?: boolean | null;
}) {
  const [agentId, setAgentId] = useState(initialAgentId);
  const [message, setMessage] = useState("");
  const [draftLoading, setDraftLoading] = useState(initialDraftLoading);
  const [visibility, setVisibility] = useState<Visibility>("workspace");
  const [keepOnlyMe, setKeepOnlyMe] = useState(false);
  const state = useComposerAgent({
    workspaceId: WORKSPACE_ID,
    agentId,
    canCreatePrivateChat,
    visibility,
    setVisibility,
    keepOnlyMe,
  });
  void draftLoading;
  Object.assign(api, {
    state,
    message,
    visibility,
    setAgentId,
    setMessage,
    setDraftLoading,
    setKeepOnlyMe,
  });
  return null;
}

async function harness(
  client: object,
  props: Omit<Parameters<typeof ComposerAgentHarness>[0], "api"> = {},
): Promise<Harness> {
  const api: Partial<Harness> = {};
  await render(
    <AgentsTestHost context={appContext(client)}>
      <ComposerAgentHarness api={api} {...props} />
    </AgentsTestHost>,
  );
  return api as Harness;
}

async function step(action: () => void) {
  await act(async () => action());
  await flush();
}

test("a chosen agent is selected and the composer stays as it is", async () => {
  const agent = makeAgent({ name: "Onboarding" });
  const api = await harness(fakeAgentsClient([agent]), { agentId: agent.id, draftLoading: true });
  expect(api.state.loading).toBe(false);
  expect(api.state.agent?.id).toBe(agent.id);
  expect(api.state.selection).toMatchObject({ kind: "ready", name: "Onboarding" });
  await step(() => api.setDraftLoading(false));
  expect(api.message).toBe("");
  // What the person typed is theirs: choosing or leaving an agent keeps it.
  await step(() => api.setMessage("My own question"));
  const other = makeAgent({ name: "Other" });
  const two = await harness(fakeAgentsClient([agent, other]), { agentId: agent.id });
  await step(() => two.setMessage("Typed"));
  await step(() => two.setAgentId(other.id));
  expect(two.message).toBe("Typed");
  await step(() => two.setAgentId(undefined));
  expect(two.message).toBe("Typed");
  expect(two.state.selection).toBeNull();
});

test("Send waits while the agent loads, and an agent that can't be read blocks it with the reason", async () => {
  const agent = makeAgent({ name: "Slow" });
  const client = fakeAgentsClient([agent], { holdGetAgent: true });
  const api = await harness(client, { agentId: agent.id });
  expect(api.state.loading).toBe(true);
  expect(api.state.agent).toBeNull();
  expect(api.state.blocker).toBeNull();
  expect(api.state.selection).toMatchObject({ kind: "loading" });
  await step(() => client.releaseGetAgent());
  expect(api.state.loading).toBe(false);
  expect(api.state.agent?.id).toBe(agent.id);

  const missing = await harness(fakeAgentsClient([]), {
    agentId: "aaaaaaaa-aaaa-4aaa-8aaa-ffffffffffff",
  });
  expect(missing.state.loading).toBe(false);
  expect(missing.state.agent).toBeNull();
  expect(missing.state.blocker).toBeTruthy();
  expect(missing.state.selection).toMatchObject({ kind: "error" });
});

test("an Only me agent makes the chat Only me, and going back restores the earlier choice unless the person chose", async () => {
  const mine = makeAgent({ name: "Notes", visibility: "private" });
  const shared = makeAgent({ name: "Team" });
  const api = await harness(fakeAgentsClient([mine, shared]), { agentId: mine.id });
  expect(api.state.onlyMe).toBe(true);
  expect(api.visibility).toBe("private");
  await step(() => api.setAgentId(shared.id));
  expect(api.visibility).toBe("workspace");
  await step(() => api.setAgentId(mine.id));
  expect(api.visibility).toBe("private");
  await step(() => api.state.visibilityChosen());
  await step(() => api.setAgentId(undefined));
  expect(api.visibility).toBe("private");
});

test("going back to Opengeni keeps the chat Only me while an Only me project needs it", async () => {
  const mine = makeAgent({ name: "Notes", visibility: "private" });
  const api = await harness(fakeAgentsClient([mine]), { agentId: mine.id });
  expect(api.visibility).toBe("private");
  // The person then picks an Only me project, which needs an Only me chat.
  await step(() => api.setKeepOnlyMe(true));
  await step(() => api.setAgentId(undefined));
  expect(api.visibility).toBe("private");
});

test("New Chat: a long paste waits for a chosen Only me agent to load, then uploads Only me", async () => {
  const { useFileAttachments, usePasteChips, newChatAgentAudience, newChatPasteUploadsGate } =
    await import("../src/hooks/use-file-attachments");
  const mine = makeAgent({ name: "Notes", visibility: "private" });
  const client = fakeAgentsClient([mine], { holdGetAgent: true }) as ReturnType<
    typeof fakeAgentsClient
  > & { uploadFile?: unknown };
  const scopes: unknown[] = [];
  client.uploadFile = async (_workspace: string, input: { scope?: string; filename: string }) => {
    scopes.push(input.scope);
    // The earlier visit's upload never finishes.
    if (scopes.length === 1) return new Promise(() => {});
    return {
      id: crypto.randomUUID(),
      workspaceId: WORKSPACE_ID,
      status: "ready",
      filename: input.filename,
      safeFilename: input.filename,
      contentType: "text/plain",
      sizeBytes: 3,
      sha256: null,
      bucket: "b",
      objectKey: "k",
      createdAt: "2026-12-10T00:00:00.000Z",
      updatedAt: "2026-12-10T00:00:00.000Z",
    };
  };
  const api: {
    ready?: boolean | "unavailable";
    pasteAsFile?: boolean | undefined;
    pasteKept?: () => Promise<void>;
    statuses?: string[];
  } = {};
  // As New Chat wires it: a shared workspace default, its saved draft already
  // shown, and an agent chosen from the launch link.
  function NewChatHarness() {
    const [visibility, setVisibility] = useState<Visibility>("workspace");
    const agent = useComposerAgent({
      workspaceId: WORKSPACE_ID,
      agentId: mine.id,
      canCreatePrivateChat: true,
      visibility,
      setVisibility,
    });
    const ready = newChatPasteUploadsGate(
      { reason: "available" },
      "read",
      newChatAgentAudience({
        agentChosen: true,
        loading: agent.loading,
        failed: agent.blocker !== null,
        onlyMe: agent.onlyMe,
        visibility,
      }),
    );
    const files = useFileAttachments({
      client: client as never,
      workspaceId: WORKSPACE_ID,
      draftKey: "new-chat",
      scope: visibility === "private" ? "personal" : "workspace",
      pasteUploadsReady: ready,
    });
    const composerFiles = usePasteChips(files, ready === true);
    Object.assign(api, {
      ready,
      pasteAsFile: composerFiles.pasteAsFile,
      statuses: files.attachments.map((attachment) => attachment.status),
    });
    return null;
  }
  function ParkPaste() {
    const files = useFileAttachments({
      client: client as never,
      workspaceId: WORKSPACE_ID,
      draftKey: "new-chat",
    });
    const { addFiles } = files;
    useEffect(() => {
      addFiles([new File(["abc"], "Pasted text.txt", { type: "text/plain" })], {
        pastedText: { lines: 40 },
      });
    }, [addFiles]);
    return null;
  }
  // A paste left uploading on an earlier visit to New Chat comes back with it.
  await render(
    <AgentsTestHost context={appContext(client)}>
      <ParkPaste />
    </AgentsTestHost>,
  );
  expect(scopes).toHaveLength(1);
  await unmountCurrent();
  await render(
    <AgentsTestHost context={appContext(client)}>
      <NewChatHarness />
    </AgentsTestHost>,
  );
  await flush();
  // The agent is loading: new long pastes stay text, the kept one waits, and
  // nothing uploads.
  expect(api.ready).toBe(false);
  expect(api.pasteAsFile).toBe(false);
  expect(api.statuses).toEqual(["uploading"]);
  expect(scopes).toHaveLength(1);
  // It loads as Only me: the chat turns Only me and the paste uploads that way.
  await step(() => client.releaseGetAgent());
  expect(api.ready).toBe(true);
  expect(api.pasteAsFile).toBe(true);
  expect(scopes.slice(1)).toEqual(["personal"]);
  expect(api.statuses).toEqual(["ready"]);
});

test("New Chat's paste gate follows the chosen agent", async () => {
  const { newChatAgentAudience } = await import("../src/hooks/use-file-attachments");
  const agent = { agentChosen: true, loading: false, failed: false, onlyMe: false };
  expect(newChatAgentAudience({ ...agent, agentChosen: false, visibility: "workspace" })).toBe(
    "settled",
  );
  expect(newChatAgentAudience({ ...agent, loading: true, visibility: "workspace" })).toBe(
    "waiting",
  );
  expect(newChatAgentAudience({ ...agent, failed: true, visibility: "workspace" })).toBe("failed");
  expect(newChatAgentAudience({ ...agent, onlyMe: true, visibility: "workspace" })).toBe("waiting");
  expect(newChatAgentAudience({ ...agent, onlyMe: true, visibility: "private" })).toBe("settled");
  expect(newChatAgentAudience({ ...agent, visibility: "workspace" })).toBe("settled");
});

test("where Only me chats aren't available, an Only me agent says so and never starts a chat", async () => {
  const mine = makeAgent({ name: "Notes", visibility: "private" });
  const api = await harness(fakeAgentsClient([mine]), {
    agentId: mine.id,
    canCreatePrivateChat: false,
  });
  expect(api.state.agent).toBeNull();
  expect(api.state.blocker).toBe(AGENT_ONLY_ME_UNAVAILABLE);
  expect(api.state.selection).toMatchObject({ kind: "error", name: "Notes" });
  expect(api.visibility).toBe("workspace");
  expect(api.message).toBe("");
  // Not known yet: Send waits rather than failing.
  const unknown = await harness(fakeAgentsClient([mine]), {
    agentId: mine.id,
    canCreatePrivateChat: null,
  });
  expect(unknown.state.loading).toBe(true);
  expect(unknown.state.blocker).toBeNull();
});

test("a chat started with an agent is created with its agentId and icon", () => {
  const request = buildCreateSessionRequest({
    currentResources: [],
    submission: { text: "Set me up." },
    selectedTools: [],
    defaultModel: "gpt-5.4",
    defaultReasoningEffort: "medium",
    defaultLatencyMode: "standard",
    clientEventId: "event-1",
    idempotencyKey: "create-1",
    agent: {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-000000000001",
      avatar: { kind: "emoji", emoji: "🚀", hue: 210 },
    },
  });
  expect(request.agentId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-000000000001");
  expect(request.profile).toEqual({ avatar: { kind: "emoji", emoji: "🚀", hue: 210 } });
  expect(
    buildCreateSessionRequest({
      currentResources: [],
      submission: { text: "Hi" },
      selectedTools: [],
      defaultModel: "gpt-5.4",
      defaultReasoningEffort: "medium",
      defaultLatencyMode: "standard",
      clientEventId: "event-2",
      idempotencyKey: "create-2",
    }).agentId,
  ).toBeUndefined();
});

test("the new-chat page starts chats through the agent hooks, never an ordinary chat in an agent's place", async () => {
  const source = moduleSource("packages/react/src/app/routes/sessions-index.tsx");
  for (const wiring of [
    "useComposerAgent({",
    "text: message,",
    "agentError={composerAgent.blocker}",
    "workspaceUnavailable={composerAgent.onlyMe ? AGENT_ONLY_ME_CHAT : null}",
    // Send's one guard (its enabled state, the early-Send hold, the guard
    // Send runs and voice) reads the agent.
    "agentLoading: composerAgent.loading,",
    "agentBlocked: composerAgent.blocker !== null,",
    "getNewSessionSendBlocker({ ...sendState, voice: realtimeModel !== null })",
    'voiceSendBlocker === "agent"',
    "keepOnlyMe: selectedProjectOnlyMe,",
  ]) {
    expect(source).toContain(wiring);
  }
  // Both the text and the voice start send the agent.
  expect(source.split("agent: newSessionAgent,").length - 1).toBe(2);
});

// --- Form: lengths, Only me, Make this an agent --------------------------------

test("long text is never cut: a count shows near the limit and Save says what to shorten", async () => {
  const client = fakeAgentsClient([]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Long one"));
  const instructions = container.querySelectorAll<HTMLTextAreaElement>("textarea")[0]!;
  expect(instructions.hasAttribute("maxlength")).toBe(false);
  await act(async () => setValue(instructions, "x".repeat(20_001)));
  expect(instructions.value.length).toBe(20_001);
  expect(container.textContent).toContain("20,001 / 20,000");
  await act(async () => button(container, "Create agent").click());
  await flush();
  expect(container.textContent).toContain("Shorten it to 20,000 characters. It has 20,001.");
  expect(client.calls.some((call) => call[0] === "createAgent")).toBe(false);
});

test("an agent over the limit as stored still saves other changes, and says why its Instructions stay", async () => {
  const agent = makeAgent({ name: "Long one", instructions: "x".repeat(20_030) });
  const client = fakeAgentsClient([agent]);
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <EditAgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(container.textContent).toContain(INSTRUCTIONS_OVER_LIMIT_HINT);
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Long desk"));
  await act(async () => button(container, "Save").click());
  await flush();
  const update = client.calls.find((call) => call[0] === "updateAgent")?.[3] as
    | Record<string, unknown>
    | undefined;
  expect(update).toMatchObject({ name: "Long desk" });
  expect(update && "instructions" in update).toBe(false);
});

test("Anyone in the organization takes an organization admin, and says who can then see the chat", async () => {
  const radio = (container: HTMLElement, label: string) =>
    [...container.querySelectorAll<HTMLElement>("[role='radio']")].find(
      (element) => element.textContent?.trim() === label,
    );
  const member = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([]))}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const memberOption = radio(member, "Anyone in Acme");
  expect(memberOption).toBeDefined();
  expect(
    memberOption?.getAttribute("aria-disabled") ?? memberOption?.getAttribute("disabled"),
  ).not.toBeNull();
  expect(ORGANIZATION_ACCESS_ADMIN_ONLY).toBe("Only an organization admin can choose this.");
  const first = mounted!;
  await act(async () => first.unmount());
  first.container.remove();

  const client = fakeAgentsClient([]);
  const orgAdmin = appContext(client, {
    accessContext: {
      subjectId: "user-me",
      subjectLabel: "Maja",
      workspaceGrants: [],
      accountGrants: [
        {
          accountId: "account-1",
          subjectId: "user-me",
          permissions: ["account:admin"],
          metadata: { accountName: "Acme" },
        },
      ],
    },
  });
  const container = await render(
    <AgentsTestHost context={orgAdmin}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const name = container.querySelector<HTMLInputElement>("input[placeholder='Release manager']")!;
  await act(async () => setValue(name, "Help desk"));
  await act(async () => radio(container, "Anyone in Acme")!.click());
  expect(container.textContent).toContain("People in your organization can ask Help desk");
  await act(async () => button(container, "Create agent").click());
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent")?.[2] as
    | Record<string, unknown>
    | undefined;
  expect(created?.visibility).toBe("organization");
});

test("an organization admin (not only the owner) can choose Anyone in the organization", async () => {
  const optionDisabled = async (clientConfig: unknown) => {
    const container = await render(
      <AgentsTestHost
        context={appContext(fakeAgentsClient([]), {
          clientConfig,
          accessContext: {
            subjectId: "user-me",
            subjectLabel: "Maja",
            workspaceGrants: [],
            accountGrants: [
              {
                accountId: "account-1",
                subjectId: "user-me",
                role: "admin",
                // An admin's account permissions: no owner-only account:admin.
                permissions: ["account:read", "members:manage", "workspace:create", "billing:read"],
                metadata: { accountName: "Acme" },
              },
            ],
          },
        })}
      >
        <NewAgentPage workspaceId={WORKSPACE_ID} />
      </AgentsTestHost>,
    );
    const option = [...container.querySelectorAll<HTMLElement>("[role='radio']")].find(
      (element) => element.textContent?.trim() === "Anyone in Acme",
    );
    expect(option).toBeDefined();
    const disabled =
      option!.getAttribute("aria-disabled") === "true" || option!.hasAttribute("disabled");
    const current = mounted!;
    await act(async () => current.unmount());
    current.container.remove();
    return disabled;
  };
  // Signed in as themselves: the API's organization administration.
  expect(
    await optionDisabled({ auth: { mode: "managedSession" }, productAccessMode: "managed" }),
  ).toBe(false);
  // No signed-in session (an embedder's key): the role alone doesn't count.
  expect(await optionDisabled(undefined)).toBe(true);
});

test("Only me is off with a reason where Only me chats aren't available", async () => {
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([], { canCreatePrivate: false }))}>
      <NewAgentPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const onlyMe = [...container.querySelectorAll<HTMLElement>("[role='radio']")].find(
    (element) => element.textContent?.trim() === "Only me",
  );
  expect(onlyMe?.getAttribute("aria-disabled") ?? onlyMe?.getAttribute("disabled")).not.toBeNull();
  expect(ONLY_ME_UNAVAILABLE).toBe("Only me chats aren't available here.");
});

test("Make this an agent takes the chat's instructions, and its back link names the chat", async () => {
  const sessionId = "dddddddd-dddd-4ddd-8ddd-000000000010";
  const client = fakeAgentsClient([], {
    session: { title: "Release check", instructions: "Check the open release PRs first." },
  });
  let path = "";
  const container = await render(
    <AgentsTestHost context={appContext(client)} onLocation={(location) => (path = location.href)}>
      <NewAgentPage workspaceId={WORKSPACE_ID} sourceSessionId={sessionId} />
    </AgentsTestHost>,
  );
  const instructions = container.querySelectorAll<HTMLTextAreaElement>("textarea")[0]!;
  expect(instructions.value).toBe("Check the open release PRs first.");
  await act(async () => button(container, "Release check").click());
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/sessions/${sessionId}`);
});

// --- Export and Import -----------------------------------------------------------

test("Export writes an .agent.json that Import reads back with its Instructions", () => {
  const agent = makeAgent({
    name: "Release manager",
    description: "Plans releases",
    avatar: { kind: "image", artifactId: "f".repeat(32) } as never,
    instructions: "Check the open PRs first.",
    memory: { enabled: true, collectionId: "c1", scope: "workspace", reviewFirst: false },
  });
  const file = agentFile(agent);
  expect(file).toEqual({
    format: "opengeni.agent",
    version: 1,
    name: "Release manager",
    description: "Plans releases",
    avatar: null,
    instructions: "Check the open PRs first.",
    memoryEnabled: true,
    visibility: "workspace",
  });
  expect(agentFileName(agent)).toBe("release-manager.agent.json");
  expect(agentFileName({ name: "Résumé helper" })).toBe("resume-helper.agent.json");
  const parsed = parseAgentFile(JSON.stringify(file));
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.request).toEqual({
    name: "Release manager",
    description: "Plans releases",
    avatar: null,
    instructions: "Check the open PRs first.",
    memoryEnabled: true,
  });
  // An older file's First message is still sent; the server joins it to the Instructions.
  const older = parseAgentFile(JSON.stringify({ ...file, firstMessage: "Which repositories?" }));
  expect(older.ok && older.request.firstMessage).toBe("Which repositories?");
  const onlyMe = parseAgentFile(JSON.stringify({ ...file, visibility: "private" }));
  expect(onlyMe.ok && onlyMe.request.visibility).toBe("private");
  // An organization agent's file imports as a shared one: opening it to the
  // organization stays an organization admin's choice.
  const organization = parseAgentFile(JSON.stringify({ ...file, visibility: "organization" }));
  expect(organization.ok).toBe(true);
  expect(organization.ok && organization.request.visibility).toBeUndefined();
  expect(parseAgentFile(JSON.stringify({ ...file, visibility: "team" })).ok).toBe(false);
  expect(parseAgentFile(JSON.stringify({ ...file, version: 2 })).ok).toBe(false);
  expect(parseAgentFile(JSON.stringify({ ...file, instructions: 3 })).ok).toBe(false);
});

async function importAgentFile(canCreatePrivate: boolean | "unreadable") {
  const client = fakeAgentsClient([], { canCreatePrivate: canCreatePrivate !== false });
  if (canCreatePrivate === "unreadable") {
    client.getSessionTenancyCreateCapabilities = async () => {
      throw new Error("offline");
    };
  }
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const input = container.querySelector<HTMLInputElement>("input[type='file']")!;
  const text = JSON.stringify(agentFile(makeAgent({ name: "Notes", visibility: "private" })));
  const file = { name: "notes.agent.json", text: async () => text } as unknown as File;
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  await flush();
  await flush();
  const created = client.calls.find((call) => call[0] === "createAgent");
  return (created?.[2] as { visibility?: string } | undefined)?.visibility;
}

test("an imported Only me agent stays Only me, and is shared only where Only me chats aren't available", async () => {
  expect(await importAgentFile(true)).toBe("private");
  expect(await importAgentFile(false)).toBe("workspace");
  // Not knowing never stops the import: the server decides.
  expect(await importAgentFile("unreadable")).toBe("private");
});

// --- Lists: no stale rows --------------------------------------------------------

test("a Show more from the previous filter never lands in the new list", async () => {
  const agent = makeAgent({ name: "Data team" });
  const chat = (id: number, title: string) => ({
    sessionId: `dddddddd-dddd-4ddd-8ddd-${String(id).padStart(12, "0")}`,
    title,
    visibility: "workspace" as const,
    createdBySubjectId: "user-me",
    source: "app" as const,
    slack: null,
    createdAt: "2026-10-30T09:00:00.000Z",
    updatedAt: "2026-10-30T09:00:00.000Z",
  });
  const client = fakeAgentsClient([agent]);
  let releaseMore: () => void = () => undefined;
  client.listAgentChats = async (_workspace: string, _id: string, request) => {
    const { filter, cursor } = request as { filter: string; cursor?: string };
    if (cursor) {
      await new Promise<void>((resolve) => (releaseMore = resolve));
      return { chats: [chat(3, "Older mine")], nextCursor: null };
    }
    return filter === "yours"
      ? { chats: [chat(1, "Mine")], nextCursor: "more" }
      : { chats: [chat(2, "Everyone's chat")], nextCursor: null };
  };
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  // Recent work opens at Everyone's for a shared agent; the person picks Yours.
  const yours = [...container.querySelectorAll<HTMLElement>("[role='radio'], button")].find(
    (element) => element.textContent?.trim() === "Yours",
  )!;
  await act(async () => yours.click());
  await flush();
  await act(async () => button(container, "Show more").click());
  const everyone = [...container.querySelectorAll<HTMLElement>("[role='radio'], button")].find(
    (element) => element.textContent?.trim() === "Everyone's",
  )!;
  await act(async () => everyone.click());
  await flush();
  await act(async () => releaseMore());
  await flush();
  expect(container.textContent).toContain("Everyone's chat");
  expect(container.textContent).not.toContain("Older mine");
  expect(container.textContent).not.toContain("Mine");
});

const TRIAGE_TEMPLATE = {
  key: "triage",
  name: "Triage",
  description: "Sorts new issues and hands real bugs to Bug fixer.",
  avatar: null,
  instructions: "Triage new work.",
  memoryEnabled: true,
  toolPermissions: [],
  skills: [],
  suggestedTriggers: [
    {
      name: "When a GitHub issue opens",
      instructions: "Triage it.",
      schedule: null,
      triggers: [{ source: { kind: "github" }, eventTypes: ["issues.opened"] }],
    },
    {
      name: "When a Linear issue is created",
      instructions: "Triage it.",
      schedule: null,
      triggers: [
        {
          source: { kind: "webhook", adapter: "custom", preset: "linear" },
          eventTypes: ["Issue.create"],
        },
      ],
    },
  ],
};

test("a mention trigger says the GitHub App's handle before and after it is turned on", async () => {
  const agent = makeAgent({ name: "Standup" });
  const client = fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound", mentionHandle: "@opengeni-ai" },
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const row = container.querySelector<HTMLElement>(
    "[data-agent-common-trigger='mentioned_on_pull_request']",
  )!;
  expect(row.textContent).toContain("A comment that mentions @opengeni-ai and says “Standup”");
  await act(async () => row.querySelector<HTMLElement>("[role='switch']")!.click());
  await flush();
  expect(container.querySelector("[data-agent-trigger-sentence]")?.textContent).toBe(
    "When someone mentions @opengeni-ai and says “Standup” on a pull request",
  );
});

test("the agent page's Repositories: chosen once on the agent, each change saved at once", async () => {
  const agent = makeAgent({ name: "Scanner" });
  const client = fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] });
  const repo = (id: number, fullName: string) => ({
    id,
    installationId: 9,
    fullName,
    cloneUrl: `https://github.com/${fullName}.git`,
    defaultBranch: "main",
  });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [repo(1, "acme/api"), repo(2, "acme/web"), repo(3, "acme/docs")],
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const section = () => container.querySelector<HTMLElement>("[data-agent-repositories]")!;
  expect(section().textContent).toContain("Choose what it works on.");
  // Adding is the + on the section title, as When it works adds.
  expect(
    section().querySelector("[data-slot='section-action'] [aria-label='Add a repository']"),
  ).not.toBeNull();
  const add = async (fullName: string) => {
    await act(async () =>
      section().querySelector<HTMLElement>("[aria-label='Add a repository']")!.click(),
    );
    await flush();
    const option = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((entry) =>
      entry.textContent?.includes(fullName),
    )!;
    await act(async () => option.click());
    await flush();
  };
  await add("acme/web");
  await add("acme/api");
  const updates = client.calls
    .filter((call) => call[0] === "updateAgent")
    .map((call) => call[3] as { expectedVersion: number; repositories: unknown[] });
  expect(updates.map((update) => update.expectedVersion)).toEqual([1, 2]);
  expect(updates[1]!.repositories).toEqual([
    { githubRepositoryId: 2, githubInstallationId: 9, fullName: "acme/web", enabled: true },
    { githubRepositoryId: 1, githubInstallationId: 9, fullName: "acme/api", enabled: true },
  ]);
  expect(
    [...section().querySelectorAll("[data-agent-repository]")].map((row) =>
      row.getAttribute("data-agent-repository"),
    ),
  ).toEqual(["acme/web", "acme/api"]);
  expect(section().textContent).toContain("Every new chat and run opens these.");
  // No remove button on the row: Remove is in its ⋯.
  expect(section().querySelector("[aria-label^='Remove ']")).toBeNull();
  await removeFromMenu(section(), "acme/web");
  const last = client.calls.filter((call) => call[0] === "updateAgent").at(-1)![3] as {
    repositories: { fullName: string }[];
  };
  expect(last.repositories.map((entry) => entry.fullName)).toEqual(["acme/api"]);
});

test("every list on the agent page has one switch per row, in the same place, and Remove only in ⋯", async () => {
  const repository = (id: number, fullName: string, enabled?: boolean) => ({
    fullName,
    githubRepositoryId: id,
    githubInstallationId: 9,
    defaultBranch: "main",
    ...(enabled === undefined ? {} : { enabled }),
  });
  const agent = makeAgent({
    name: "Scanner",
    slack: [slackAvailability()],
    repositories: [
      repository(1, "acme/api"),
      repository(2, "acme/web"),
      repository(3, "acme/docs", false),
    ],
  });
  const task = (id: string, status: string) => ({
    id,
    name: id,
    status,
    schedule: { type: "manual" },
    visibility: "workspace",
    creatorLocked: false,
    ownerSubjectId: "user-me",
    events: {
      triggers: [
        { sourceId: GITHUB_SOURCE.id, eventTypes: ["pull_request.opened"], conditions: [] },
      ],
    },
    agentConfig: { agentId: agent.id },
  });
  const client = fakeAgentsClient([agent], {
    eventSources: [GITHUB_SOURCE],
    tasks: [task("task-on", "active"), task("task-off", "paused")],
  });
  const host = (
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [1, 2, 3].map((id) => ({
          id,
          installationId: 9,
          fullName: ["acme/api", "acme/web", "acme/docs"][id - 1]!,
          cloneUrl: "",
          defaultBranch: "main",
        })),
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>
  );
  let container = await render(host);
  const rows = [
    ...container.querySelectorAll<HTMLElement>(
      "[data-agent-slack-trigger], [data-agent-trigger], [data-agent-suggested-trigger], [data-agent-repository]",
    ),
  ];
  expect(rows.length).toBeGreaterThanOrEqual(6);
  for (const row of rows) {
    // One switch, the last control of the row; no remove button beside it.
    const controls = row.querySelector<HTMLElement>("[data-agent-row-controls]")!;
    const switches = controls.querySelectorAll("[role='switch']");
    expect(switches).toHaveLength(1);
    // Every row has its ⋯ before the switch, whatever its kind or state.
    expect(controls.querySelector("[aria-label^='More actions for ']")).not.toBeNull();
    // Nothing shows after it (only a disabled switch's hidden reason).
    const slot = [...controls.children].find((child) => child.contains(switches[0]!))!;
    let next = slot.nextElementSibling;
    while (next) {
      expect(next.hasAttribute("hidden")).toBe(true);
      next = next.nextElementSibling;
    }
    expect(row.querySelector("button[aria-label^='Remove ']")).toBeNull();
  }
  const section = () => container.querySelector<HTMLElement>("[data-agent-repositories]")!;
  const on = () =>
    [...section().querySelectorAll("[data-agent-repository]")].map((row) => [
      row.getAttribute("data-agent-repository"),
      row.getAttribute("data-agent-repository-on"),
    ]);
  expect(on()).toEqual([
    ["acme/api", "true"],
    ["acme/web", "true"],
    ["acme/docs", "false"],
  ]);
  expect(section().textContent).toContain(
    "New chats open the ones that are on. Chats that already have one keep it.",
  );
  const flip = async (fullName: string) => {
    await act(async () =>
      section()
        .querySelector<HTMLButtonElement>(`[data-agent-repository='${fullName}'] [role='switch']`)!
        .click(),
    );
    await flush();
  };
  // Off: saved at once, and it stays listed.
  await flip("acme/web");
  const saved = () =>
    (
      client.calls.filter((call) => call[0] === "updateAgent").at(-1)![3] as {
        repositories: { fullName: string; enabled: boolean }[];
      }
    ).repositories.map((entry) => [entry.fullName, entry.enabled]);
  expect(saved()).toEqual([
    ["acme/api", true],
    ["acme/web", false],
    ["acme/docs", false],
  ]);
  // Away and back: still off.
  await act(async () => mounted!.unmount());
  mounted = null;
  container = await render(host);
  expect(on()).toEqual([
    ["acme/api", "true"],
    ["acme/web", "false"],
    ["acme/docs", "false"],
  ]);
  // Back on restores it; all off says so.
  await flip("acme/docs");
  expect(saved()).toEqual([
    ["acme/api", true],
    ["acme/web", false],
    ["acme/docs", true],
  ]);
  await flip("acme/api");
  await flip("acme/docs");
  expect(on().map(([, value]) => value)).toEqual(["false", "false", "false"]);
  expect(section().textContent).toContain(
    "All off: new chats open none of them. Chats that already have one keep it.",
  );
});

test("a page opened before a removal returns shows it and removes from the saved list", async () => {
  const repository = (id: number, fullName: string) => ({
    fullName,
    githubRepositoryId: id,
    githubInstallationId: 9,
    defaultBranch: "main",
  });
  const agent = makeAgent({
    name: "Scanner",
    repositories: [repository(1, "acme/api"), repository(2, "acme/web")],
  });
  const client = fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] });
  const pending: (() => void)[] = [];
  const update = client.updateAgent.bind(client);
  client.updateAgent = (...args: Parameters<typeof update>) =>
    new Promise((resolve, reject) => {
      pending.push(() => void update(...args).then(resolve, reject));
    });
  const host = (
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [1, 2].map((id) => ({
          id,
          installationId: 9,
          fullName: id === 1 ? "acme/api" : "acme/web",
          cloneUrl: "",
          defaultBranch: "main",
        })),
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>
  );
  let container = await render(host);
  const shown = () =>
    [...container.querySelectorAll("[data-agent-repository]")].map((row) =>
      row.getAttribute("data-agent-repository"),
    );
  const section = () => container.querySelector<HTMLElement>("[data-agent-repositories]")!;
  await removeFromMenu(section(), "acme/api");
  // Away and back before it returns: the page reads the agent as it was.
  await act(async () => mounted!.unmount());
  mounted = null;
  container = await render(host);
  expect(shown()).toEqual(["acme/api", "acme/web"]);
  await removeFromMenu(section(), "acme/web");
  await act(async () => pending.shift()!());
  await flush();
  // The first removal shows here too, and the second is made from it.
  expect(shown()).toEqual(["acme/web"]);
  await act(async () => pending.shift()!());
  await flush();
  const updates = client.calls
    .filter((call) => call[0] === "updateAgent")
    .map((call) => call[3] as { expectedVersion: number; repositories: unknown[] });
  expect(updates.map((entry) => [entry.expectedVersion, entry.repositories.length])).toEqual([
    [1, 1],
    [2, 0],
  ]);
  expect(shown()).toEqual([]);
});

test("the agent page shows Repositories only when it has some or GitHub shares some to choose", async () => {
  const standup = makeAgent({ name: "Standup" });
  const page = async (
    agent: ReturnType<typeof makeAgent>,
    githubRepos: { id: number; fullName: string }[],
  ) => {
    const container = await render(
      <AgentsTestHost
        context={appContext(fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] }), {
          githubStatus: { status: "bound" },
          githubRepos,
        })}
      >
        <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
      </AgentsTestHost>,
    );
    await flush();
    return container;
  };
  let container = await page(standup, []);
  expect(container.querySelector("[data-agent-when-it-works]")).not.toBeNull();
  expect(container.querySelector("[data-agent-repositories]")).toBeNull();
  await act(async () => mounted!.unmount());
  mounted = null;
  // One that has repositories shows them, even to someone who can't change them.
  const kept = makeAgent({
    name: "Reader",
    viewer: { canEdit: false, canManage: false, canManageSlack: false, canOpenInSlack: false },
    repositories: [
      {
        fullName: "acme/api",
        githubRepositoryId: 1,
        githubInstallationId: 9,
        defaultBranch: "main",
      },
    ],
  });
  container = await page(kept, []);
  const section = container.querySelector<HTMLElement>("[data-agent-repositories]")!;
  expect(section.querySelector("[data-agent-repository='acme/api']")).not.toBeNull();
  // Its ⋯ is there as on every row, with Remove unavailable and why.
  const readerRemove = section.querySelector<HTMLButtonElement>(
    "[data-agent-repository='acme/api'] [data-agent-row-controls] [role='menuitem']",
  )!;
  expect(readerRemove.disabled).toBe(true);
  expect(readerRemove.textContent).toContain("Only people who can edit this agent can remove it.");
  expect(section.querySelector("[aria-label='Add a repository']")).toBeNull();
  // Its switch shows it is on, and says why it can't be changed here.
  const locked = section.querySelector<HTMLElement>(
    "[data-agent-repository='acme/api'] [role='switch']",
  )!;
  expect(locked.getAttribute("aria-checked")).toBe("true");
  expect(locked.getAttribute("aria-disabled")).toBe("true");
});

test("a ready-made agent that needs a repository says so while it has none", async () => {
  const scanner = makeAgent({ name: "CVE scanner", templateKey: "cve-scanner" });
  const client = fakeAgentsClient([scanner], {
    eventSources: [GITHUB_SOURCE],
    templates: [
      {
        ...TRIAGE_TEMPLATE,
        key: "cve-scanner",
        setup: { repository: "required" },
      },
    ],
  });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [{ id: 1, installationId: 9, fullName: "acme/api", defaultBranch: "main" }],
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={scanner.id} />
    </AgentsTestHost>,
  );
  await flush();
  const section = container.querySelector<HTMLElement>("[data-agent-repositories]")!;
  expect(section.textContent).toContain("Choose at least one: it needs a repository to work on.");
});

test("a saved repository GitHub no longer shares says so, even when GitHub shares none", async () => {
  const agent = makeAgent({
    repositories: [
      {
        fullName: "acme/api",
        githubRepositoryId: 1,
        githubInstallationId: 9,
        defaultBranch: "main",
      },
    ],
  });
  const page = async (permissions: string[]) => {
    if (mounted) {
      await act(async () => mounted!.unmount());
      mounted = null;
    }
    const container = await render(
      <AgentsTestHost
        context={appContext(fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] }), {
          githubStatus: { status: "bound" },
          githubCatalogReady: true,
          githubRepos: [],
          accessContext: {
            subjectId: "user-me",
            subjectLabel: "Maja",
            workspaceGrants: [{ workspaceId: WORKSPACE_ID, subjectId: "user-me", permissions }],
            accountGrants: [],
          },
        })}
      >
        <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
      </AgentsTestHost>,
    );
    await flush();
    return container.querySelector<HTMLElement>("[data-agent-repository='acme/api']")!;
  };
  expect((await page(["github:use"])).textContent).toContain(
    "No longer shared with Opengeni on GitHub.",
  );
  // Someone who can't read the catalog learns nothing from it being empty.
  expect((await page([])).textContent).not.toContain("No longer shared");
});

test("someone without GitHub access gets no Reconnect and no guess about what is shared", async () => {
  const agent = makeAgent({
    repositories: [
      {
        fullName: "acme/api",
        githubRepositoryId: 1,
        githubInstallationId: 9,
        defaultBranch: "main",
      },
    ],
  });
  const container = await render(
    <AgentsTestHost
      context={appContext(fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] }), {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [{ id: 1, installationId: 12, fullName: "acme/api", defaultBranch: "main" }],
        accessContext: {
          subjectId: "user-me",
          subjectLabel: "Maja",
          workspaceGrants: [{ workspaceId: WORKSPACE_ID, subjectId: "user-me", permissions: [] }],
          accountGrants: [],
        },
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const row = container.querySelector<HTMLElement>("[data-agent-repository='acme/api']")!;
  expect(row.querySelector("label")?.textContent).toBe("acme/api");
  expect(row.querySelector("p")).toBeNull();
  expect(row.textContent).not.toContain("Reconnect");
});

test("a repository GitHub shares again through a new installation can be reconnected", async () => {
  const agent = makeAgent({
    repositories: [
      {
        fullName: "acme/api",
        githubRepositoryId: 1,
        githubInstallationId: 9,
        defaultBranch: "main",
      },
    ],
  });
  const client = fakeAgentsClient([agent], { eventSources: [GITHUB_SOURCE] });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        githubStatus: { status: "bound" },
        githubCatalogReady: true,
        githubRepos: [{ id: 1, installationId: 12, fullName: "acme/api", defaultBranch: "main" }],
        accessContext: {
          subjectId: "user-me",
          subjectLabel: "Maja",
          workspaceGrants: [
            { workspaceId: WORKSPACE_ID, subjectId: "user-me", permissions: ["github:use"] },
          ],
          accountGrants: [],
        },
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const row = container.querySelector<HTMLElement>("[data-agent-repository='acme/api']")!;
  expect(row.textContent).toContain("GitHub shares it again through a new installation.");
  await act(async () => button(row, "Reconnect").click());
  await flush();
  expect(client.calls).toContainEqual([
    "updateAgent",
    WORKSPACE_ID,
    agent.id,
    {
      expectedVersion: 1,
      repositories: [
        { githubRepositoryId: 1, githubInstallationId: 12, fullName: "acme/api", enabled: true },
      ],
    },
  ]);
});

test("a ready-made agent that needs a repository says why it has none to choose, and the one action", async () => {
  const scanner = makeAgent({ name: "CVE scanner", templateKey: "cve-scanner" });
  const client = fakeAgentsClient([scanner], {
    eventSources: [GITHUB_SOURCE],
    templates: [{ ...TRIAGE_TEMPLATE, key: "cve-scanner", setup: { repository: "required" } }],
  });
  const grants = (permissions: string[]) => ({
    subjectId: "user-me",
    subjectLabel: "Maja",
    workspaceGrants: [{ workspaceId: WORKSPACE_ID, subjectId: "user-me", permissions }],
    accountGrants: [],
  });
  const section = async (status: string, permissions: string[]) => {
    if (mounted) {
      await act(async () => mounted!.unmount());
      mounted = null;
    }
    const container = await render(
      <AgentsTestHost
        context={appContext(client, {
          githubStatus: { status },
          githubCatalogReady: true,
          githubRepos: [],
          accessContext: grants(permissions),
        })}
      >
        <AgentPage workspaceId={WORKSPACE_ID} agentId={scanner.id} />
      </AgentsTestHost>,
    );
    await flush();
    const found = container.querySelector<HTMLElement>("[data-agent-repositories]")!;
    // Never an empty list to pick from.
    expect(found.querySelector("[aria-label='Add a repository']")).toBeNull();
    return found;
  };
  // GitHub isn't connected: Connect GitHub, for someone who can connect it.
  let shown = await section("unbound", ["scheduled_tasks:manage", "github:use", "github:manage"]);
  expect(shown.textContent).toContain(
    "It needs a repository to work on. Connect GitHub to choose one.",
  );
  expect(shown.querySelector("[data-agent-repositories-connect]")?.textContent).toBe(
    "Connect GitHub",
  );
  // Someone who uses GitHub here but can't connect it is told who can.
  shown = await section("unbound", ["scheduled_tasks:manage", "github:use"]);
  expect(shown.textContent).toContain(
    "It needs a repository to work on. Ask an admin to connect GitHub.",
  );
  expect(shown.querySelector("[data-agent-repositories-connect]")).toBeNull();
  // A server without the GitHub App says so, with nothing to press.
  shown = await section("disabled", ["scheduled_tasks:manage", "github:use", "github:manage"]);
  expect(shown.textContent).toContain("This server isn't set up for GitHub.");
  expect(shown.querySelector("[data-agent-repositories-connect]")).toBeNull();
  // Connected, but GitHub shares none: no Connect button.
  shown = await section("bound", ["scheduled_tasks:manage", "github:use", "github:manage"]);
  expect(shown.textContent).toContain("GitHub doesn't share any with Opengeni yet.");
  expect(shown.querySelector("[data-agent-repositories-connect]")).toBeNull();
  // Without GitHub access here the catalog is empty for them: say so instead.
  shown = await section("unbound", ["scheduled_tasks:manage"]);
  expect(shown.textContent).toContain("You need GitHub access in this workspace to choose one.");
  expect(shown.querySelector("[data-agent-repositories-connect]")).toBeNull();
});

test("the agent page's triggers and suggestions; Settings' Can use, Memory entries and Skills", async () => {
  const agent = makeAgent({
    name: "Triage",
    templateKey: "triage",
    memory: { enabled: true, collectionId: "c1", scope: "workspace", reviewFirst: false },
    toolPermissions: [{ connector: "github.com", tool: "merge_pull_request", permission: "block" }],
    skills: [{ name: "release-notes" }],
  });
  const trigger = {
    id: "eeeeeeee-eeee-4eee-8eee-000000000001",
    name: "Triage: When a GitHub issue opens",
    status: "active",
    schedule: { type: "manual" },
    events: {
      triggers: [{ source: { kind: "github" }, eventTypes: ["issues.opened"], conditions: [] }],
    },
    agentConfig: { agentId: agent.id },
  };
  const client = fakeAgentsClient([agent], {
    templates: [TRIAGE_TEMPLATE],
    tasks: [trigger, { ...trigger, id: "other", name: "Unrelated", agentConfig: {} }],
    capabilities: [
      {
        id: "cap-gmail",
        name: "Gmail",
        kind: "mcp",
        source: "integration",
        enabled: true,
        providerDomain: "gmail.com",
        connectionRef: { providerDomain: "gmail.com" },
        tools: [{ kind: "mcp", id: "gmail" }],
      },
    ],
    skills: ["release-notes"],
    memoryEntries: [
      {
        id: "m1",
        version: 3,
        revision: { title: "Release day", preview: "Releases go out on Tuesdays." },
      },
    ],
  });
  let path = "";
  const container = await render(
    <AgentsTestHost context={appContext(client)} onLocation={(location) => (path = location.href)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  // Only this agent's automations are its triggers, and a set-up suggestion isn't offered again.
  // The server filters them by agent.
  expect(client.calls).toContainEqual([
    "listScheduledTasks",
    WORKSPACE_ID,
    { agentId: agent.id, limit: 200 },
  ]);
  expect(container.querySelectorAll("[data-agent-trigger]").length).toBe(1);
  const suggested = [...container.querySelectorAll("[data-agent-suggested-trigger]")];
  expect(suggested.map((row) => row.textContent)).toEqual([
    // A ready-made agent (Triage) is offered only its own suggestions, not PR triggers.
    expect.stringContaining("When a Linear issue is created"),
  ]);
  // One flat list on the page: no box, no "Suggested" label or tag, the
  // ready-made one after the agent's own, in the same rows with a switch.
  const whenItWorks = container.querySelector<HTMLElement>("[data-agent-when-it-works]")!;
  expect(whenItWorks.getAttribute("data-variant")).toBe("open");
  expect(whenItWorks.textContent).not.toContain("Suggested");
  const rows = [
    ...whenItWorks.querySelectorAll("[data-agent-trigger], [data-agent-suggested-trigger]"),
  ];
  expect(rows.indexOf(suggested[0]!)).toBe(rows.length - 1);
  // No Set up button on the row: its setup is in its ⋯, the switch is the action.
  const onRow = [...suggested[0]!.querySelectorAll("button")].filter(
    (element) => !element.closest("[role='menu']"),
  );
  expect(onRow.map((element) => element.textContent)).not.toContainEqual(
    expect.stringContaining("Set up"),
  );
  expect(
    [...suggested[0]!.querySelectorAll("[role='menu'] [role='menuitem']")].map(
      (item) => item.textContent,
    ),
  ).toEqual(["Set up…"]);
  // Switching it on opens the light dialog at the suggestion, because it
  // needs a choice first. The full form stays one link away.
  await act(async () => suggested[0]!.querySelector<HTMLButtonElement>("[role='switch']")!.click());
  await flush();
  const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
  expect(dialog.textContent).toContain("When a Linear issue is created");
  await act(async () => button(dialog, "Open full form").click());
  await flush();
  expect(path).toBe(
    `/workspaces/${WORKSPACE_ID}/automations/new?agent=${agent.id}&agentTrigger=1&returnTo=agent`,
  );
  // Pausing a trigger pauses its automation.
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[data-agent-trigger] [role='switch']")!.click(),
  );
  await flush();
  expect(client.calls).toContainEqual(["pauseScheduledTask", WORKSPACE_ID, trigger.id]);
  await act(async () => mounted!.unmount());
  mounted = null;

  // Can use, Memory and Skills are in Settings.
  const settings = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  // Can use lists only connections with a rule: Opengeni's own GitHub tools,
  // whose row holds the ready-made agent's github.com rule, and not Gmail.
  expect(settings.querySelector("[data-agent-can-use='gmail.com']")).toBeNull();
  const github = settings.querySelector<HTMLElement>("[data-agent-can-use='github.com']")!;
  expect(github.textContent).toContain("GitHub");
  expect(github.querySelector("[data-slot='logo-tile']")).not.toBeNull();
  // Tools show by readable name; the built-in and GitHub MCP names of one
  // action share a row.
  expect(github.textContent).toContain("Merge pull request");
  expect(github.textContent).not.toContain("merge_pull_request");
  await act(async () =>
    [...github.querySelectorAll("button")]
      .find((b) => b.textContent?.includes("Choose per tool"))!
      .click(),
  );
  await flush();
  expect(github.textContent?.split("Merge pull request").length).toBe(2);
  expect(github.textContent).not.toContain("pull_request_merge");
  expect(settings.textContent).not.toContain("github.com · merge_pull_request");
  // Memory entries are listed and can be removed at the version read.
  expect(settings.textContent).toContain("Releases go out on Tuesdays.");
  await act(async () =>
    settings.querySelector<HTMLButtonElement>("[aria-label='Remove Release day']")!.click(),
  );
  await flush();
  expect(client.calls).toContainEqual([
    "archiveKnowledgeEntry",
    WORKSPACE_ID,
    "m1",
    { operationId: expect.any(String), expectedVersion: 3 },
  ]);
  expect(settings.textContent).not.toContain("Releases go out on Tuesdays.");
  // Skills show by name, linked to the Skill's page.
  const skill = [...settings.querySelectorAll("a")].find(
    (link) => link.textContent === "Release notes",
  )!;
  expect(skill.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/plugins?section=skills&open=skill%3Askill-release-notes`,
  );
});

const GITHUB_SOURCE = {
  id: "source-gh",
  name: "Acme GitHub",
  kind: "github",
  status: "active",
} as {
  id: string;
  name: string;
  kind: string;
  status: string;
  statusReason?: string | null;
  statusReasonCode?: string | null;
  [field: string]: unknown;
};

async function openAgentTrigger(
  options: {
    agent?: Parameters<typeof makeAgent>[0];
    eventTriggers?: boolean;
    eventSources?: (typeof GITHUB_SOURCE)[];
    createTaskError?: unknown;
    createSourceError?: unknown;
    updateSourceError?: unknown;
    chatsError?: unknown;
    chatsPageSize?: number;
    suggestion?: string;
    githubStatus?: string;
    githubRepos?: { id: number; fullName: string; [key: string]: unknown }[];
    githubCatalogReady?: boolean;
    /** Chats in the workspace, given the agent's id. */
    sessions?: (agentId: string) => { id: string; title: string; agentId?: string | null }[];
  } = {},
) {
  const agent = makeAgent({ name: "Triage", templateKey: "triage", ...options.agent });
  const client = fakeAgentsClient([agent], {
    templates: [TRIAGE_TEMPLATE],
    eventSources: options.eventSources ?? [],
    createTaskError: options.createTaskError,
    createSourceError: options.createSourceError,
    updateSourceError: options.updateSourceError,
    chatsError: options.chatsError,
    chatsPageSize: options.chatsPageSize,
    sessions: options.sessions?.(agent.id),
  });
  let path = "";
  let state: Record<string, unknown> = {};
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        clientConfig: { eventTriggers: { enabled: options.eventTriggers ?? true } },
        ...(options.githubStatus ? { githubStatus: { status: options.githubStatus } } : {}),
        ...(options.githubRepos ? { githubRepos: options.githubRepos } : {}),
        ...(options.githubCatalogReady === undefined
          ? {}
          : { githubCatalogReady: options.githubCatalogReady }),
      })}
      onLocation={(location) => {
        path = location.href;
        state = location.state;
      }}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  if (options.suggestion) {
    const row = [...container.querySelectorAll<HTMLElement>("[data-agent-suggested-trigger]")].find(
      (entry) => entry.textContent?.includes(options.suggestion!),
    )!;
    await act(async () => row.querySelector<HTMLButtonElement>("[role='switch']")!.click());
  } else {
    await act(async () => button(container, "Add automation").click());
  }
  await flush();
  const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
  return { agent, client, dialog, path: () => path, state: () => state };
}

function createdTask(client: { calls: unknown[][] }) {
  return client.calls.find((call) => call[0] === "createScheduledTask")?.[2] as
    | Record<string, any>
    | undefined;
}

test("a suggested trigger is set up in place: its source is filled in and no message is needed", async () => {
  const { agent, client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
  });
  expect(dialog.textContent).toContain("When a GitHub issue opens");
  expect(dialog.textContent).toContain("Visible to the workspace.");
  expect(dialog.textContent).toContain("Acme GitHub");
  // The message is optional and starts at the suggestion's.
  expect(dialog.querySelector("textarea")!.value).toBe("Triage it.");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  expect(request.name).toBe("Triage: When a GitHub issue opens");
  // Left to the server, which shares it unless a source is only the person's.
  expect(request).not.toHaveProperty("visibility");
  expect(request.runMode).toBe("new_session_per_run");
  expect(request.schedule).toEqual({ type: "manual" });
  expect(request.agentConfig.agentId).toBe(agent.id);
  expect(request.agentConfig.prompt).toBe("Triage it.");
  expect(request.events.triggers).toEqual([
    expect.objectContaining({ sourceId: "source-gh", eventTypes: ["issues.opened"] }),
  ]);
  // The new trigger is listed and its suggestion isn't offered again.
  expect(document.body.querySelector("[role='dialog']")).toBeNull();
  expect(document.body.querySelectorAll("[data-agent-trigger]").length).toBe(1);
  expect(
    [...document.body.querySelectorAll("[data-agent-suggested-trigger]")].map(
      (row) => row.textContent,
    ),
  ).toEqual([
    // A ready-made agent (Triage) is offered only its own suggestions, not PR triggers.
    expect.stringContaining("When a Linear issue is created"),
  ]);
});

test("a trigger that can't be Only me is shared only when the person says so", async () => {
  const { client, dialog } = await openAgentTrigger({
    eventSources: [{ ...GITHUB_SOURCE, visibility: "private" }],
    suggestion: "When a GitHub issue opens",
    createTaskError: Object.assign(new Error("refused"), {
      status: 422,
      details: { code: "private_event_source_needs_audience" },
    }),
  });
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)).not.toHaveProperty("visibility");
  expect(dialog.querySelector("[role='alert']")!.textContent).toContain(
    "everyone in the workspace can see it and its chats",
  );
  expect(dialog.textContent).toContain("Visible to the workspace.");
  client.calls.length = 0;
  await act(async () => button(dialog, "Share and add").click());
  await flush();
  expect(createdTask(client)).toMatchObject({ visibility: "workspace" });
});

test("a suggestion's GitHub source is added on save once GitHub is connected", async () => {
  const { client, dialog } = await openAgentTrigger({
    suggestion: "When a GitHub issue opens",
    githubStatus: "bound",
  });
  expect(dialog.querySelector("[data-agent-trigger-setup='create']")?.textContent).toContain(
    "GitHub",
  );
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const added = client.calls.find((call) => call[0] === "createEventSource");
  expect(added?.[2]).toEqual({ kind: "github" });
  expect(createdTask(client)!.events.triggers[0].sourceId).toEqual(expect.any(String));
});

test("without GitHub connected, connecting it is the one action", async () => {
  const { client, dialog, path } = await openAgentTrigger({
    suggestion: "When a GitHub issue opens",
    githubStatus: "unbound",
  });
  expect(dialog.querySelector("[data-agent-trigger-setup='connect_github']")).not.toBeNull();
  expect(dialog.querySelector("textarea")).toBeNull();
  await act(async () => button(dialog, "Connect GitHub").click());
  await flush();
  expect(decodeURIComponent(path())).toBe(
    `/workspaces/${WORKSPACE_ID}/plugins?open=integration:github`,
  );
  expect(createdTask(client)).toBeUndefined();
});

test("a kind that needs its own setup opens Add a source at that kind", async () => {
  const { client, dialog, path } = await openAgentTrigger({
    suggestion: "When a Linear issue is created",
  });
  expect(dialog.querySelector("[data-agent-trigger-setup='add_source']")?.textContent).toContain(
    "Linear",
  );
  await act(async () => button(dialog, "Add Linear").click());
  await flush();
  expect(path()).toBe(`/workspaces/${WORKSPACE_ID}/automations/sources/new?kind=linear`);
  expect(createdTask(client)).toBeUndefined();
});

test("a blank trigger on a schedule saves with the default message, Only me like its agent", async () => {
  const { client, dialog } = await openAgentTrigger({
    agent: { visibility: "private", ownerSubjectId: "user-me" },
    eventTriggers: false,
  });
  expect(dialog.textContent).toContain("Each run starts a new chat with Triage. Only you see it.");
  expect(dialog.querySelector("[role='radiogroup']")).toBeNull();
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  expect(request.visibility).toBe("private");
  expect(request.agentConfig.prompt).toBe("Do your scheduled work.");
  expect(request.schedule.type).toBe("calendar");
  expect(request.name).toStartWith("Triage: ");
});

/** Add automation starts at a few outcomes; every source and kind is behind Other events. */
async function showOtherEvents(dialog: HTMLElement) {
  const other = dialog.querySelector<HTMLButtonElement>("[data-agent-trigger-other]");
  if (other) await act(async () => other.click());
}

async function pickTrigger(dialog: HTMLElement, key: string) {
  if (!dialog.querySelector(`[data-agent-trigger-option='${key}']`)) await showOtherEvents(dialog);
  const tile = dialog.querySelector<HTMLButtonElement>(`[data-agent-trigger-option='${key}']`);
  if (!tile) throw new Error(`no trigger option ${key}`);
  return act(async () => tile.click());
}

test("Add automation starts at outcomes; Other events lists the person's sources and every kind", async () => {
  const { client, dialog } = await openAgentTrigger({ eventSources: [GITHUB_SOURCE] });
  // A few outcomes first, no raw event types.
  expect(dialog.querySelector("[data-agent-trigger-option]")).toBeNull();
  expect(dialog.textContent).toContain("An issue gets a label");
  expect(dialog.textContent).toContain("A pull request opens");
  expect(dialog.textContent).toContain("On a schedule");
  expect(dialog.textContent).not.toContain("pull_request.opened");
  await showOtherEvents(dialog);
  const options = [...dialog.querySelectorAll<HTMLElement>("[data-agent-trigger-option]")].map(
    (tile) => tile.dataset.agentTriggerOption,
  );
  // The schedule is an outcome, not repeated under Other events.
  expect(options).not.toContain("schedule");
  expect(options).toContain("source:source-gh");
  for (const kind of ["slack", "gmail", "linear", "webhook", "mcp"]) {
    expect(options).toContain(`new:${kind}`);
  }
  // Nothing is picked yet; saving says so.
  expect(dialog.querySelector("textarea")).toBeNull();
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)).toBeUndefined();
  expect(dialog.textContent).toContain("Choose what starts it.");
  // A source asks for its events before saving.
  await pickTrigger(dialog, "source:source-gh");
  await flush();
  expect(dialog.querySelector("textarea")?.placeholder).toBe("Handle this event.");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)).toBeUndefined();
});

test("Create a webhook makes its URL right there, then its events start the agent", async () => {
  const { client, dialog } = await openAgentTrigger({});
  await pickTrigger(dialog, "new:webhook");
  await flush();
  expect(dialog.querySelector("[data-agent-trigger-setup='create_webhook']")).not.toBeNull();
  await act(async () => button(dialog, "Create webhook").click());
  await flush();
  expect(client.calls.find((call) => call[0] === "createEventSource")?.[2]).toEqual(
    expect.objectContaining({ kind: "webhook", adapter: "standard", visibility: "workspace" }),
  );
  const shown = [
    ...dialog.querySelectorAll<HTMLInputElement>("[data-agent-trigger-webhook] input"),
  ].map((input) => input.value);
  expect(shown).toEqual([expect.stringContaining("https://hooks.example.com/"), "whsec_test"]);
  expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
  expect(button(dialog, "Add automation")).toBeTruthy();
});

test("Linear's webhook is made in place and takes its secret in one field, never shown again", async () => {
  const { client, dialog } = await openAgentTrigger({});
  await pickTrigger(dialog, "new:linear");
  await flush();
  expect(dialog.querySelector("[data-agent-trigger-setup='create_pasted']")).not.toBeNull();
  await act(async () => button(dialog, "Add Linear").click());
  await flush();
  const request = client.calls.find((call) => call[0] === "createEventSource")?.[2];
  expect(request).toEqual(expect.objectContaining({ kind: "webhook", adapter: "custom" }));
  expect(request).not.toHaveProperty("signingSecret");
  // The URL to paste into Linear, and one field for the secret it shows.
  const secretStep = dialog.querySelector<HTMLElement>("[data-agent-trigger-secret]")!;
  expect(secretStep).not.toBeNull();
  const url = secretStep.querySelector<HTMLTextAreaElement | HTMLInputElement>("textarea, input");
  expect(url?.value).toContain("https://hooks.example.com/");
  const field = secretStep.querySelector<HTMLInputElement>("input[type='password']")!;
  expect(field).not.toBeNull();
  expect(dialog.querySelector("textarea")).toBeNull();
  // Too short: refused here, nothing sent.
  await act(async () => setValue(field, "short"));
  await act(async () => button(dialog, "Save signing secret").click());
  await flush();
  expect(client.calls.some((call) => call[0] === "updateEventSource")).toBe(false);
  expect(dialog.textContent).toContain("Paste the signing secret Linear shows.");
  await act(async () => setValue(field, "  lin_wh_secret_value_123  "));
  await act(async () => button(dialog, "Save signing secret").click());
  await flush();
  const update = client.calls.find((call) => call[0] === "updateEventSource");
  expect(update?.[3]).toEqual({ signingSecret: "lin_wh_secret_value_123" });
  // Saved: the value is gone from the dialog; it only says the secret is set.
  expect(dialog.querySelector("[data-agent-trigger-secret]")).toBeNull();
  expect(dialog.innerHTML).not.toContain("lin_wh_secret_value_123");
  expect(dialog.querySelector("[data-agent-trigger-secret-set]")?.textContent).toContain(
    "Signing secret set.",
  );
  expect(button(dialog, "Add automation")).toBeTruthy();
  // Replace opens an empty field again, and Keep current goes back.
  await act(async () => button(dialog, "Replace").click());
  await flush();
  const again = dialog.querySelector<HTMLInputElement>(
    "[data-agent-trigger-secret] input[type='password']",
  );
  expect(again?.value).toBe("");
  await act(async () => button(dialog, "Keep current signing secret").click());
  await flush();
  expect(dialog.querySelector("[data-agent-trigger-secret]")).toBeNull();
});

/** A Linear webhook made earlier, still waiting for the secret Linear shows. */
function waitingLinearSource(viewerAccess: "manage" | "use") {
  return {
    id: "source-linear",
    name: "Team Linear",
    kind: "webhook",
    adapter: "custom",
    format: { preset: "linear", signature: { scheme: "hmac_sha256" } },
    status: "blocked",
    statusReasonCode: "awaiting_secret",
    statusReason: "Paste the signing secret Linear shows for this webhook.",
    awaitingSigningSecret: true,
    webhookUrl: "https://hooks.example.com/source-linear",
    mcp: null,
    viewerAccess,
  };
}

test("a waiting webhook can be picked to paste its secret, then added as a trigger", async () => {
  const { client, dialog } = await openAgentTrigger({
    eventSources: [waitingLinearSource("manage")],
  });
  await pickTrigger(dialog, "source:source-linear");
  await flush();
  const field = dialog.querySelector<HTMLInputElement>(
    "[data-agent-trigger-secret] input[type='password']",
  )!;
  expect(field).not.toBeNull();
  await act(async () => setValue(field, "lin_wh_secret_value_123"));
  await act(async () => button(dialog, "Save signing secret").click());
  await flush();
  expect(client.calls.find((call) => call[0] === "updateEventSource")?.[2]).toBe("source-linear");
  expect(dialog.querySelector("[data-agent-trigger-secret-set] [role='status']")?.textContent).toBe(
    "Signing secret set.",
  );
  expect(button(dialog, "Add automation")).toBeTruthy();
});

test("someone who may only use a waiting webhook can't pick it to paste its secret", async () => {
  const { dialog } = await openAgentTrigger({ eventSources: [waitingLinearSource("use")] });
  await flush();
  await showOtherEvents(dialog);
  const option = dialog.querySelector<HTMLElement>(
    "[data-agent-trigger-option='source:source-linear']",
  );
  expect(option?.textContent ?? dialog.textContent).toContain("Its owner pastes the secret.");
});

test("a refused secret stays on the field and nothing is kept on the page", async () => {
  const refused = Object.assign(new Error("Opengeni API 422: signing secret is too short"), {
    status: 422,
  });
  const { dialog } = await openAgentTrigger({
    eventSources: [waitingLinearSource("manage")],
    updateSourceError: refused,
  });
  await pickTrigger(dialog, "source:source-linear");
  await flush();
  const field = dialog.querySelector<HTMLInputElement>(
    "[data-agent-trigger-secret] input[type='password']",
  )!;
  await act(async () => setValue(field, "lin_wh_secret_value_123"));
  await act(async () => button(dialog, "Save signing secret").click());
  await flush();
  // Still on the field, which says what went wrong; the value is never an attribute.
  expect(dialog.querySelector("[data-agent-trigger-secret]")).not.toBeNull();
  expect(dialog.querySelector("[data-agent-trigger-secret-set]")).toBeNull();
  expect(
    dialog
      .querySelector("[data-agent-trigger-secret] input[type='password']")
      ?.getAttribute("aria-invalid"),
  ).toBe("true");
  expect(dialog.innerHTML).not.toContain("lin_wh_secret_value_123");
});

async function chooseFrom(dialog: HTMLElement, current: string, option: string) {
  const trigger = [...dialog.querySelectorAll<HTMLElement>("[role='combobox']")].find((entry) =>
    entry.textContent?.includes(current),
  );
  if (!trigger) throw new Error(`no menu showing ${current}`);
  await act(async () => trigger.click());
  await flush();
  const items = [...document.querySelectorAll<HTMLElement>("[role='option']")];
  const offered = items.map((entry) => entry.textContent);
  const item = items.find((entry) => entry.textContent?.includes(option));
  if (!item) throw new Error(`no option ${option}`);
  await act(async () => item.click());
  await flush();
  return offered;
}

test("a GitHub trigger covers every repository, or only the chosen ones; runs open their event's", async () => {
  const { client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [
      { id: 1, fullName: "acme/api" },
      { id: 2, fullName: "acme/web" },
      { id: 3, fullName: "acme/docs" },
    ],
  });
  const field = dialog.querySelector<HTMLElement>("[data-agent-trigger-repositories]")!;
  expect(field.textContent).toContain("All repositories");
  await chooseFrom(dialog, "All repositories", "acme/api");
  const offered = await chooseFrom(dialog, "Add a repository", "acme/web");
  expect(offered).toEqual(["acme/web", "acme/docs"]);
  await act(async () => button(dialog, "Remove acme/web").click());
  await chooseFrom(dialog, "Add a repository", "acme/docs");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  // No repository is cloned for every run; the condition chooses them.
  expect(request.agentConfig.resources).toEqual([]);
  expect(request.events.triggers[0].conditions).toEqual([
    { field: "data.repository.full_name", op: "in", value: ["acme/api", "acme/docs"] },
  ]);
});

test("a GitHub trigger that continues one chat keeps its chosen repositories open there", async () => {
  const repo = (id: number, fullName: string) => ({
    id,
    installationId: 9,
    fullName,
    cloneUrl: `https://github.com/${fullName}.git`,
    defaultBranch: "main",
  });
  const { client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [repo(1, "acme/api"), repo(2, "acme/web")],
  });
  await chooseFrom(dialog, "New chat each run", "One chat for this automation");
  await chooseFrom(dialog, "All repositories", "acme/web");
  expect(dialog.textContent).toContain("Fires for these, and the chat opens them.");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  expect(request.runMode).toBe("reusable_session");
  expect(
    request.agentConfig.resources.map((resource: { uri: string; githubRepositoryId: number }) => [
      resource.uri,
      resource.githubRepositoryId,
    ]),
  ).toEqual([["https://github.com/acme/web.git", 2]]);
  expect(request.events.triggers[0].conditions).toEqual([
    { field: "data.repository.full_name", op: "equals", value: "acme/web" },
  ]);
});

test("a continued chat opens at most 5 repositories; more chosen wait for some to go", async () => {
  const repo = (id: number) => ({
    id,
    installationId: 9,
    fullName: `acme/r${id}`,
    cloneUrl: `https://github.com/acme/r${id}.git`,
    defaultBranch: "main",
  });
  const { client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [1, 2, 3, 4, 5, 6].map(repo),
  });
  await chooseFrom(dialog, "All repositories", "acme/r1");
  for (const id of [2, 3, 4, 5, 6]) await chooseFrom(dialog, "Add a repository", `acme/r${id}`);
  await chooseFrom(dialog, "New chat each run", "One chat for this automation");
  expect(dialog.textContent).toContain("A chat opens at most 5. Remove 1.");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)).toBeUndefined();
  await act(async () => button(dialog, "Remove acme/r6").click());
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)!.agentConfig.resources).toHaveLength(5);
});

test("a trigger's runs start a new chat by default, or continue one of this agent's chats", async () => {
  const { agent, client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    sessions: (agentId) => [
      { id: "chat-triage", title: "Weekly triage", agentId },
      { id: "chat-other", title: "Someone else's agent", agentId: "another-agent" },
      { id: "chat-plain", title: "Plain chat", agentId: null },
    ],
  });
  expect(dialog.textContent).toContain("Each run starts a new chat with Triage");
  await chooseFrom(dialog, "New chat each run", "An existing chat");
  // Only chats with this agent are offered, and one must be picked.
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)).toBeUndefined();
  expect(dialog.textContent).toContain("Choose a chat.");
  expect(await chooseFrom(dialog, "Choose a chat", "Weekly triage")).toEqual([
    expect.stringContaining("Weekly triage"),
  ]);
  expect(dialog.textContent).toContain("Each run continues a chat with Triage");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  expect(request.runMode).toBe("existing_session");
  expect(request.targetSessionId).toBe("chat-triage");
  expect(request.agentConfig.agentId).toBe(agent.id);
});

test("a shared trigger the person may not add says so in the dialog", async () => {
  const forbidden = Object.assign(new Error("Opengeni API 403: missing permission"), {
    status: 403,
  });
  const { dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    createTaskError: forbidden,
  });
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(dialog.textContent).toContain(AGENT_TRIGGER_SHARED_DENIED);
  expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
});

test("a suggestion's source that can't be added says why, not the shared-automation refusal", async () => {
  const forbidden = Object.assign(new Error("Opengeni API 403: missing permission"), {
    status: 403,
  });
  const { client, dialog } = await openAgentTrigger({
    suggestion: "When a GitHub issue opens",
    githubStatus: "bound",
    createSourceError: forbidden,
  });
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(client.calls.some((call) => call[0] === "createEventSource")).toBe(true);
  expect(createdTask(client)).toBeUndefined();
  expect(dialog.textContent).not.toContain(AGENT_TRIGGER_SHARED_DENIED);
  expect(dialog.textContent).toContain(userErrorText(forbidden));
  expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
});

test("a paused GitHub source shows greyed with why, and GitHub isn't offered as new", async () => {
  const { dialog } = await openAgentTrigger({
    eventSources: [
      { ...GITHUB_SOURCE, status: "disabled", statusReasonCode: "turned_off", statusReason: null },
    ],
  });
  await showOtherEvents(dialog);
  const tile = dialog.querySelector<HTMLButtonElement>(
    "[data-agent-trigger-option='source:source-gh']",
  )!;
  expect(tile.disabled).toBe(true);
  expect(tile.textContent).toContain("Turned off.");
  expect(dialog.querySelector("[data-agent-trigger-option='new:github']")).toBeNull();
  await act(async () => tile.click());
  await flush();
  expect(tile.getAttribute("aria-checked")).toBe("false");
});

test("Open full form starts the form at the source picked", async () => {
  const { dialog, path } = await openAgentTrigger({ eventSources: [GITHUB_SOURCE] });
  await pickTrigger(dialog, "source:source-gh");
  await flush();
  const link = dialog.querySelector<HTMLButtonElement>("[data-agent-trigger-full-form]")!;
  await act(async () => link.click());
  await flush();
  const url = new URL(path(), "https://example.test");
  expect(url.pathname).toBe(`/workspaces/${WORKSPACE_ID}/automations/new`);
  expect(url.searchParams.get("source")).toBe("source-gh");
  expect(url.searchParams.get("returnTo")).toBe("agent");
});

test("Open full form keeps the note and chat choice, out of the address", async () => {
  const { dialog, path, state } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    sessions: (agentId) => [{ id: "chat-3", title: "Old triage", agentId }],
  });
  const note = dialog.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    const setNative = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setNative.call(note, "Label it and reply");
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await chooseFrom(dialog, "New chat each run", "An existing chat");
  await chooseFrom(dialog, "Choose a chat", "Old triage");
  const link = dialog.querySelector<HTMLButtonElement>("[data-agent-trigger-full-form]")!;
  await act(async () => link.click());
  await flush();
  expect(state().agentTriggerStart).toEqual({
    note: "Label it and reply",
    chat: { mode: "existing_session", sessionId: "chat-3" },
  });
  expect(path()).not.toContain("Label");
});

test("An existing chat lists the agent's chats, filtered by the server, across pages", async () => {
  const { dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    chatsPageSize: 2,
    sessions: (agentId) => [
      { id: "chat-1", title: "Other 1", agentId: "another-agent" },
      { id: "chat-2", title: "Other 2", agentId: null },
      { id: "chat-3", title: "New triage", agentId },
      { id: "chat-4", title: "Mid triage", agentId },
      { id: "chat-5", title: "Old triage", agentId },
    ],
  });
  await chooseFrom(dialog, "New chat each run", "An existing chat");
  expect(await chooseFrom(dialog, "Choose a chat", "Old triage")).toEqual([
    expect.stringContaining("New triage"),
    expect.stringContaining("Mid triage"),
    expect.stringContaining("Old triage"),
  ]);
});

test("An existing chat that can't be read says so, not that there are none", async () => {
  const { dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    chatsError: new Error("Opengeni API 500: down"),
  });
  await chooseFrom(dialog, "New chat each run", "An existing chat");
  expect(dialog.textContent).toContain("Couldn't load chats with Triage.");
  expect(dialog.textContent).not.toContain("No chats with Triage yet.");
  expect(button(dialog, "Try again")).toBeTruthy();
});

test("a listed GitHub connection's row also offers Opengeni's own GitHub tools", async () => {
  const agent = makeAgent({
    name: "Fixer",
    toolPermissions: [{ connector: "github.com", tool: "*", permission: "ask" }],
  });
  const client = fakeAgentsClient([agent], {
    capabilities: [
      {
        id: "cap-github",
        name: "GitHub MCP",
        kind: "mcp",
        source: "integration",
        enabled: true,
        providerDomain: "github.com",
        connectionRef: { providerDomain: "github.com" },
        tools: [{ kind: "mcp", id: "github" }],
      },
    ],
    connectorTools: { "cap-github": ["search_code"] },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentSettingsPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const rows = container.querySelectorAll<HTMLElement>("[data-agent-can-use='github.com']");
  expect(rows).toHaveLength(1);
  const perTool = [...rows[0]!.querySelectorAll("button")].find((b) =>
    b.textContent?.includes("Choose per tool"),
  )!;
  await act(async () => perTool.click());
  await flush();
  expect(rows[0]!.textContent).toContain("Search code");
  // The toggle names the tool list it opens.
  expect(document.getElementById(perTool.getAttribute("aria-controls")!)?.textContent).toContain(
    "Search code",
  );
  expect(rows[0]!.textContent).toContain("Merge pull request");
});

test("Agents features only PR reviewer, Optimizer and Incident responder, each until it is added here", async () => {
  const keys = [
    "triage",
    "bug-fixer",
    "pr-reviewer",
    "cve-scanner",
    "incident-responder",
    "dependency-updater",
    "product-analyst",
    "optimizer",
    "knowledge-curator",
  ];
  const templates = await Promise.all(
    keys.map(
      async (key) =>
        (await import(`../../core/src/agent-templates/${key}.agent.json`)).default as {
          key: string;
          name: string;
          description: string;
        },
    ),
  );
  const client = fakeAgentsClient(
    [makeAgent({ name: "PR reviewer", templateKey: "pr-reviewer" })],
    {
      templates,
    },
  );
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await flush();
  const text = container.textContent ?? "";
  const byKey = new Map(templates.map((template) => [template.key, template]));
  // PR reviewer is already here, so it isn't offered again.
  expect(text).not.toContain(byKey.get("pr-reviewer")!.description);
  for (const key of ["optimizer", "incident-responder"]) {
    expect(text).toContain(byKey.get(key)!.name);
    expect(text).toContain(byKey.get(key)!.description);
  }
  // The other ready-made agents stay available by their links, not featured here.
  for (const key of [
    "triage",
    "bug-fixer",
    "cve-scanner",
    "dependency-updater",
    "product-analyst",
    "knowledge-curator",
  ]) {
    expect(text).not.toContain(byKey.get(key)!.description);
  }
});

test("with no agents, the page asks what the first one should do, then offers ready-made ones", async () => {
  const client = fakeAgentsClient([], { templates: [TRIAGE_TEMPLATE, REVIEWER_TEMPLATE] });
  let path = "";
  const container = await render(
    <AgentsTestHost context={canCreate(client)} onLocation={(location) => (path = location.href)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  await flush();
  // The prompt is the one create action; the header keeps only ⋯, and there is nothing to filter.
  expect(container.querySelector("h1")?.textContent).toBe("Agents");
  expect(container.querySelector("[data-new-agent]")).toBeNull();
  expect(container.querySelector("[aria-label='More ways to add an agent']")).not.toBeNull();
  expect(container.querySelector("[role='radiogroup']")).toBeNull();
  const first = container.querySelector<HTMLElement>("[data-agents-first]")!;
  expect(first.textContent).toContain("What should your first agent do?");
  expect(first.textContent).toContain("Or start from a ready-made agent");
  // Featured ready-made agents show once, as cards, never in the menu too; Triage isn't featured.
  const readyMade = [...container.querySelectorAll<HTMLElement>("[data-ready-made-agent]")];
  expect(readyMade.map((card) => card.dataset.readyMadeAgent)).toEqual(["pr-reviewer"]);
  // Describing it opens its guided setup, with the words kept.
  const field = first.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(field, "Summarize merged pull requests every Friday");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => button(container, "Create with chat").click());
  const opened = new URL(path, "https://app.test");
  expect(opened.pathname).toBe(`/workspaces/${WORKSPACE_ID}/agents/setup`);
  expect(opened.searchParams.get("describe")).toBe("Summarize merged pull requests every Friday");
});

function canCreate(client: object) {
  return appContext(client, {
    accessContext: {
      subjectId: "user-me",
      subjectLabel: "Maja",
      workspaceGrants: [
        {
          workspaceId: WORKSPACE_ID,
          subjectId: "user-me",
          principalKind: "human_session",
          permissions: ["sessions:read", "sessions:create", "artifacts:read", "artifacts:publish"],
        },
      ],
      accountGrants: [],
    },
  });
}

const REVIEWER_TEMPLATE = {
  ...TRIAGE_TEMPLATE,
  key: "pr-reviewer",
  name: "PR reviewer",
  description: "Reviews pull requests.",
  suggestedTriggers: [],
};

test("Ready-made lists the agents not added yet under the workspace's; a click opens its setup", async () => {
  const added = makeAgent({ name: "Triage", templateKey: "triage" });
  const client = fakeAgentsClient([added], { templates: [TRIAGE_TEMPLATE, REVIEWER_TEMPLATE] });
  let path = "";
  const container = await render(
    <AgentsTestHost context={canCreate(client)} onLocation={(location) => (path = location.href)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  const rows = [...container.querySelectorAll<HTMLAnchorElement>("[data-ready-made-agent]")];
  expect(rows.map((row) => row.dataset.readyMadeAgent)).toEqual(["pr-reviewer"]);
  expect(rows[0]!.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/agents/setup?template=pr-reviewer`,
  );
  // The workspace's own agents are cards too, above.
  expect(container.querySelector(`[data-agent-card='${added.id}']`)).not.toBeNull();
  await act(async () => rows[0]!.click());
  await flush();
  expect(path).toBe(`/workspaces/${WORKSPACE_ID}/agents/setup?template=pr-reviewer`);
  // Nothing is added on click.
  expect(client.calls.some((call) => call[0] === "createAgentFromTemplate")).toBe(false);
});

test("a ready-made agent's preview says what it does, when and what it needs; only Add agent adds it", async () => {
  const client = fakeAgentsClient([], {
    templates: [
      {
        ...TRIAGE_TEMPLATE,
        setup: {
          connections: [
            { provider: "github.com", name: "GitHub", required: true, why: "Reads issues." },
            { provider: "linear.app", name: "Linear", required: false, why: "Reads issues." },
          ],
          repository: null,
          worksWellWith: "bug-fixer",
          wontDoWithoutAsking: [
            {
              text: "Close an issue",
              permission: "block",
              connector: "github.com",
              tools: ["merge_pull_request"],
            },
          ],
          firstMessage: null,
          firstJob: null,
        },
      },
      { ...TRIAGE_TEMPLATE, key: "bug-fixer", name: "Bug fixer", suggestedTriggers: [] },
    ],
    readiness: {
      triage: {
        ...POSTHOG_MISSING,
        connections: [
          {
            ...POSTHOG_MISSING.connections[0],
            provider: "github.com",
            name: "GitHub",
            connected: true,
          },
        ],
        missing: [],
        ready: true,
      },
    },
  });
  let added: { id: string } | null = null;
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <ReadyMadeAgentPreview
        workspaceId={WORKSPACE_ID}
        templateKey="triage"
        onBack={() => undefined}
        onAdded={(agent) => (added = agent)}
      />
    </AgentsTestHost>,
  );
  expect(container.querySelector("h1")?.textContent).toBe("Triage");
  // Its job is said once, in the header.
  expect(
    container.textContent!.split("Sorts new issues and hands real bugs to Bug fixer.").length - 1,
  ).toBe(1);
  const when = container.querySelector<HTMLElement>("[data-ready-made-when]")!;
  expect(when.textContent).toContain("When a Linear issue is created");
  expect(when.textContent).not.toContain("Issue.create");
  const needs = [...container.querySelectorAll<HTMLElement>("[data-ready-made-need]")];
  expect(needs.map((need) => need.textContent)).toEqual([
    expect.stringContaining("Required"),
    expect.stringContaining("Optional"),
  ]);
  // The readiness check says GitHub is already connected for this person.
  expect(needs[0]!.textContent).toContain("Connected");
  expect(needs[1]!.textContent).not.toContain("Connected");
  expect(container.querySelector("[data-ready-made-wont]")?.textContent).toContain(
    "Close an issue",
  );
  expect(container.querySelector("[data-ready-made-works-well-with]")?.textContent).toBe(
    "Bug fixer",
  );
  // Opening the preview added nothing; one Add agent does.
  expect(client.calls.some((call) => call[0] === "createAgentFromTemplate")).toBe(false);
  expect(container.querySelectorAll("[data-ready-made-add]")).toHaveLength(1);
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[data-ready-made-add]")!.click(),
  );
  await flush();
  expect(client.calls).toContainEqual(["createAgentFromTemplate", WORKSPACE_ID, "triage"]);
  expect(added).not.toBeNull();
});

test("a ready-made preview's Add hands over when the host sets it up elsewhere", async () => {
  const client = fakeAgentsClient([], { templates: [TRIAGE_TEMPLATE] });
  let handedOver = 0;
  let added = 0;
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <ReadyMadeAgentPreview
        workspaceId={WORKSPACE_ID}
        templateKey="triage"
        onBack={() => undefined}
        onAdded={() => (added += 1)}
        onAdd={() => (handedOver += 1)}
      />
    </AgentsTestHost>,
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>("[data-ready-made-add]")!.click(),
  );
  await flush();
  expect(handedOver).toBe(1);
  expect(added).toBe(0);
  expect(client.calls.some((call) => call[0] === "createAgentFromTemplate")).toBe(false);
});

test("Ready-made agents aren't offered to someone who can't add agents", async () => {
  const client = fakeAgentsClient([], { templates: [REVIEWER_TEMPLATE] });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  expect(container.querySelector("[data-ready-made-agent]")).toBeNull();
});

const APP_PACKAGE_ID = "6f1d4c2a-8b3e-8d71-9a05-3c2e7b4f1a90";
const APP_TEMPLATE = {
  key: "issue-tracker",
  name: "Issue tracker",
  description: "Track bugs and tasks.",
  team: "Engineering",
  package: {
    format: "opengeni.app-package",
    version: 1,
    packageId: APP_PACKAGE_ID,
    packageVersion: "1.0.0",
    app: { title: "Issue tracker", html: "<h1>Issues</h1>" },
    skills: [
      {
        files: [
          {
            path: "SKILL.md",
            content:
              "---\nname: issue-tracker\ndescription: File and update issues in the tracker\n---\n\nUse it.\n",
          },
        ],
      },
    ],
    automations: [{ name: "Triage new issues", prompt: "Triage {{appId}}", schedule: {} }],
  },
  preview: { records: { issues: [{ title: "Sample issue" }] } },
};

function appInstaller(responses: { id: string; status: string; replayed: boolean }[]) {
  const requests: { idempotencyKey: string }[] = [];
  return {
    requests,
    async installAppPackage(_workspaceId: string, request: { idempotencyKey: string }) {
      requests.push(request);
      const next = responses.shift()!;
      return {
        app: { id: next.id, status: next.status },
        replayed: next.replayed,
        notInstalled: [],
      } as never;
    },
  };
}

test("a ready-made app is added once; an archived copy is added fresh after it", async () => {
  const installer = appInstaller([
    { id: "app-1", status: "archived", replayed: true },
    { id: "app-2", status: "active", replayed: false },
  ]);
  const installed = await installReadyMadeApp(installer, WORKSPACE_ID, APP_TEMPLATE as never);
  expect(installed.app.id).toBe("app-2");
  expect(installer.requests.map((request) => request.idempotencyKey)).toEqual([
    "ready-made:issue-tracker",
    "ready-made:issue-tracker:after:app-1",
  ]);
});

test("Available lists ready-made apps not added here, archived ones count as not added", () => {
  const status = (archived: boolean) =>
    ({ appId: "a", packageId: APP_PACKAGE_ID, archived }) as never;
  expect(availableTemplates([APP_TEMPLATE as never], []).length).toBe(1);
  expect(availableTemplates([APP_TEMPLATE as never], [status(false)])).toEqual([]);
  expect(availableTemplates([APP_TEMPLATE as never], [status(true)]).length).toBe(1);
});

test("a newer ready-made version is offered again beside a customized copy, which gets no updates", () => {
  const version = (APP_TEMPLATE.package as { packageVersion: string }).packageVersion;
  const app = (customized: boolean, packageVersion: string) =>
    ({
      appId: "a",
      packageId: APP_PACKAGE_ID,
      archived: false,
      customized,
      packageVersion,
    }) as never;
  const template = [APP_TEMPLATE as never];
  expect(availableTemplates(template, [app(true, "0.0.1")]).length).toBe(1);
  expect(availableTemplates(template, [app(true, version)])).toEqual([]);
  expect(availableTemplates(template, [app(false, "0.0.1")])).toEqual([]);
  expect(availableTemplates(template, [app(true, "0.0.1"), app(false, "0.0.1")])).toEqual([]);
  // Enable follows the same rule: a customized older copy doesn't count as
  // added, so the newer version can still be turned on; any other copy does.
  expect(addedReadyMadeApp(APP_TEMPLATE as never, [app(true, "0.0.1")])).toBeNull();
  expect(addedReadyMadeApp(APP_TEMPLATE as never, [app(true, version)])).not.toBeNull();
  expect(addedReadyMadeApp(APP_TEMPLATE as never, [app(false, "0.0.1")])).not.toBeNull();
  expect(addedReadyMadeApp(APP_TEMPLATE as never, [])).toBeNull();
  // Open app opens the copy that counts, not a customized older one listed first.
  const current = { ...(app(false, version) as object), appId: "current" } as never;
  expect(addedReadyMadeApp(APP_TEMPLATE as never, [app(true, "0.0.1"), current])).toBe(current);
});

test("Installing a ready-made app names its Skills and automations, then opens it", async () => {
  const installer = appInstaller([{ id: "app-9", status: "active", replayed: false }]);
  const client = Object.assign(fakeAgentsClient([]), installer, {
    async listAppTemplates() {
      return [APP_TEMPLATE];
    },
  });
  let path = "";
  const container = await render(
    <AgentsTestHost context={canCreate(client)} onLocation={(location) => (path = location.href)}>
      <AvailableApps workspaceId={WORKSPACE_ID} installed={[]} />
    </AgentsTestHost>,
  );
  const row = container.querySelector<HTMLButtonElement>("[data-ready-made-app='issue-tracker']")!;
  expect(row.textContent).toContain("Issue tracker");
  await act(async () => row.click());
  await flush();
  // Nothing installs until the dialog's one Install button.
  expect(installer.requests).toEqual([]);
  const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
  // What it is and how it looks come first: its description and a preview.
  expect(dialog.textContent).toContain("Track bugs and tasks.");
  expect(dialog.querySelector("[data-app-template-preview] iframe")).not.toBeNull();
  expect(dialog.textContent).toContain("Adds the app and its Skills");
  expect(dialog.textContent).toContain("issue-tracker");
  expect(dialog.textContent).toContain("File and update issues in the tracker");
  expect(dialog.textContent).toContain("Triage new issues");
  const install = button(dialog, "Install");
  await act(async () => install.click());
  await flush();
  expect(installer.requests.map((request) => request.idempotencyKey)).toEqual([
    "ready-made:issue-tracker",
  ]);
  // The app opens on its own page.
  expect(path.startsWith(`/workspaces/${WORKSPACE_ID}/apps/app-9`)).toBe(true);
});

test("in the Opengeni app, choosing a ready-made app opens its Enable page, the one place to add it", async () => {
  const installer = appInstaller([{ id: "app-9", status: "active", replayed: false }]);
  const client = Object.assign(fakeAgentsClient([]), installer, {
    async listAppTemplates() {
      return [APP_TEMPLATE];
    },
  });
  const chosen: string[] = [];
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <AvailableApps
        workspaceId={WORKSPACE_ID}
        installed={[]}
        onChoose={(templateKey) => chosen.push(templateKey)}
      />
    </AgentsTestHost>,
  );
  const row = container.querySelector<HTMLButtonElement>("[data-ready-made-app='issue-tracker']")!;
  // Each ready-made app has its own hue, from its package (the same once added).
  expect(
    row.querySelector<HTMLElement>("[data-hued]")?.style.getPropertyValue("--og-tile-hue"),
  ).toBe(String(logoTileHue(APP_PACKAGE_ID)));
  await act(async () => row.click());
  await flush();
  expect(chosen).toEqual(["issue-tracker"]);
  expect(document.querySelector("[role='dialog']")).toBeNull();
  expect(installer.requests).toEqual([]);
});

test("Ready-made keeps its place while loading, follows the page's search, and hides when nothing matches", async () => {
  const client = Object.assign(fakeAgentsClient([]), {
    async listAppTemplates() {
      return [APP_TEMPLATE];
    },
  });
  const host = (installed: never[] | null, query: string) => (
    <AgentsTestHost context={canCreate(client)}>
      <AvailableApps workspaceId={WORKSPACE_ID} installed={installed} query={query} />
    </AgentsTestHost>
  );
  // The apps here are still loading: a placeholder holds the section's place.
  let container = await render(host(null, ""));
  expect(container.textContent).toContain("Ready-made");
  expect(container.textContent).not.toContain("Available");
  expect(container.querySelector("[aria-label='Loading ready-made apps']")).not.toBeNull();
  await unmountCurrent();
  container = await render(host([], "issue"));
  expect(container.querySelector("[data-ready-made-app='issue-tracker']")).not.toBeNull();
  await unmountCurrent();
  container = await render(host([], "payroll"));
  expect(container.textContent).toBe("");
});

test("Ready-made is one sideways row; See all shows every one when the row can't hold them", async () => {
  const client = Object.assign(fakeAgentsClient([]), {
    async listAppTemplates() {
      return [APP_TEMPLATE];
    },
  });
  // happy-dom has no layout: the row reports more content than it shows.
  const proto = HTMLElement.prototype;
  const scroll = Object.getOwnPropertyDescriptor(proto, "scrollWidth");
  const client_ = Object.getOwnPropertyDescriptor(proto, "clientWidth");
  Object.defineProperty(proto, "scrollWidth", { configurable: true, get: () => 1200 });
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 360 });
  try {
    const container = await render(
      <AgentsTestHost context={canCreate(client)}>
        <AvailableApps workspaceId={WORKSPACE_ID} installed={[]} />
      </AgentsTestHost>,
    );
    const list = () => container.querySelector<HTMLElement>("[data-ready-made-apps]")!;
    expect(list().dataset.layout).toBe("row");
    await act(async () => button(container, "See all").click());
    await flush();
    expect(list().dataset.layout).toBeUndefined();
    expect(button(container, "Show less").getAttribute("aria-expanded")).toBe("true");
    await act(async () => button(container, "Show less").click());
    await flush();
    expect(list().dataset.layout).toBe("row");
  } finally {
    if (scroll) Object.defineProperty(proto, "scrollWidth", scroll);
    else delete (proto as { scrollWidth?: number }).scrollWidth;
    if (client_) Object.defineProperty(proto, "clientWidth", client_);
    else delete (proto as { clientWidth?: number }).clientWidth;
  }
});

test("one ready-made app fills the row, with no See all", async () => {
  const client = Object.assign(fakeAgentsClient([]), {
    async listAppTemplates() {
      return [APP_TEMPLATE];
    },
  });
  const container = await render(
    <AgentsTestHost context={canCreate(client)}>
      <AvailableApps workspaceId={WORKSPACE_ID} installed={[]} />
    </AgentsTestHost>,
  );
  expect(container.querySelectorAll("[data-ready-made-app]").length).toBe(1);
  expect(container.textContent).not.toContain("See all");
  // Tiles grow into spare room, so a lone tile isn't left small at the start.
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../styles/connect.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.og-connection-catalog\[data-layout="row"\] > \* \{ flex:1 0 85%;/);
});

async function chooseOutcome(dialog: HTMLElement, title: string) {
  const card = [...dialog.querySelectorAll<HTMLElement>("[data-slot='choice-card']")].find(
    (entry) => entry.textContent?.includes(title),
  );
  if (!card) throw new Error(`no outcome ${title}`);
  await act(async () => card.click());
  await flush();
}

test("a schedule trigger asks for no repository: its runs open the agent's", async () => {
  const repo = (id: number, fullName: string) => ({
    id,
    installationId: 9,
    fullName,
    cloneUrl: `https://github.com/${fullName}.git`,
    defaultBranch: "main",
  });
  const { agent, client, dialog } = await openAgentTrigger({
    agent: {
      repositories: [1, 2, 3].map((id) => ({
        fullName: `acme/r${id}`,
        githubRepositoryId: id,
        githubInstallationId: 9,
        defaultBranch: "main",
      })),
    },
    githubRepos: [repo(1, "acme/api"), repo(2, "acme/web")],
  });
  await chooseOutcome(dialog, "On a schedule");
  expect(dialog.querySelector("[data-agent-trigger-schedule-repository]")).toBeNull();
  // It says where the runs work: the agent's repositories.
  // Under the names GitHub gives them now.
  expect(dialog.textContent).toContain(", on acme/api and 2 more.");
  // An outcome shows only what it needs: no note, no chat choice.
  expect(dialog.querySelector("textarea")).toBeNull();
  expect(dialog.textContent).not.toContain("Existing chat");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const request = createdTask(client)!;
  expect(request.schedule.type).toBe("calendar");
  expect(request.agentConfig.resources).toEqual([]);
  await act(async () => mounted!.unmount());
  mounted = null;

  // One saved with a repository before agents had theirs keeps it, and says so.
  const saved = {
    id: "task-schedule",
    status: "active",
    ownerSubjectId: "user-me",
    ...request,
    agentConfig: {
      ...request.agentConfig,
      resources: [
        {
          kind: "repository",
          uri: "https://github.com/acme/web.git",
          ref: "main",
          provider: "github",
          githubRepositoryId: 2,
          githubInstallationId: 9,
        },
      ],
    },
  };
  const page = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent], { tasks: [saved] }))}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const sentence = page.querySelector("[data-agent-trigger-sentence]")?.textContent ?? "";
  expect(sentence).toEndWith(", on acme/web");
});

test("an agent with repositories: its GitHub trigger starts in them, or in some of them", async () => {
  const mine = (id: number, fullName: string) => ({
    fullName,
    githubRepositoryId: id,
    githubInstallationId: 9,
    defaultBranch: "main",
  });
  const { client, dialog } = await openAgentTrigger({
    agent: { repositories: [mine(1, "acme/api"), mine(3, "acme/docs")] },
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [
      { id: 1, fullName: "acme/api" },
      { id: 2, fullName: "acme/web" },
      { id: 3, fullName: "acme/docs" },
    ],
  });
  const field = dialog.querySelector<HTMLElement>("[data-agent-trigger-repositories]")!;
  expect(field.textContent).toContain("The agent's repositories");
  // Narrowing offers only the agent's own.
  const offered = await chooseFrom(dialog, "The agent's repositories", "acme/docs");
  expect(offered).toEqual(["acme/api", "acme/docs"]);
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)!.events.triggers[0].conditions).toEqual([
    { field: "data.repository.full_name", op: "equals", value: "acme/docs" },
  ]);
});

test("a repository renamed on GitHub is narrowed to under its current name", async () => {
  const { client, dialog } = await openAgentTrigger({
    agent: {
      repositories: [
        {
          fullName: "acme/old",
          githubRepositoryId: 1,
          githubInstallationId: 9,
          defaultBranch: "main",
        },
      ],
    },
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [{ id: 1, fullName: "acme/new" }],
  });
  const offered = await chooseFrom(dialog, "The agent's repositories", "acme/new");
  expect(offered).toEqual(["acme/new"]);
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(createdTask(client)!.events.triggers[0].conditions).toEqual([
    { field: "data.repository.full_name", op: "equals", value: "acme/new" },
  ]);
});

test("an agent whose repositories are all off: the GitHub trigger says so and offers none", async () => {
  const off = (id: number, fullName: string) => ({
    fullName,
    githubRepositoryId: id,
    githubInstallationId: 9,
    defaultBranch: "main",
    enabled: false,
  });
  const { dialog } = await openAgentTrigger({
    agent: { repositories: [off(1, "acme/api"), off(3, "acme/docs")] },
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubRepos: [
      { id: 1, fullName: "acme/api" },
      { id: 2, fullName: "acme/web" },
      { id: 3, fullName: "acme/docs" },
    ],
  });
  expect(dialog.querySelector("[data-agent-trigger-repositories]")).toBeNull();
  expect(dialog.querySelector("[data-agent-trigger-repositories-off]")?.textContent).toBe(
    "Its repositories are all off. Turn one on under Repositories.",
  );
  expect(dialog.textContent).not.toContain("All repositories");
});

test("before GitHub's catalog has loaded, an automation isn't narrowed to a saved name", async () => {
  const { client, dialog } = await openAgentTrigger({
    agent: {
      repositories: [
        {
          fullName: "acme/old",
          githubRepositoryId: 1,
          githubInstallationId: 9,
          defaultBranch: "main",
        },
      ],
    },
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubCatalogReady: false,
  });
  expect(dialog.textContent).not.toContain("The agent's repositories");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  expect(
    createdTask(client)!.events.triggers[0].conditions.some(
      (condition: { field: string }) => condition.field === "data.repository.full_name",
    ),
  ).toBe(false);
});

test("a repository the loaded catalog doesn't list isn't offered for narrowing", async () => {
  // Someone who can't read the catalog, or GitHub no longer lists it: its
  // stored name may be an old one.
  const { dialog } = await openAgentTrigger({
    agent: {
      repositories: [
        {
          fullName: "acme/old",
          githubRepositoryId: 1,
          githubInstallationId: 9,
          defaultBranch: "main",
        },
      ],
    },
    eventSources: [GITHUB_SOURCE],
    suggestion: "When a GitHub issue opens",
    githubCatalogReady: true,
    githubRepos: [],
  });
  expect(dialog.textContent).not.toContain("The agent's repositories");
  expect(dialog.textContent).not.toContain("acme/old");
});

test("an issue-label outcome asks only for the label and confirms who can start it and whose access", async () => {
  const { client, dialog } = await openAgentTrigger({
    eventSources: [GITHUB_SOURCE],
    githubStatus: "bound",
  });
  await chooseOutcome(dialog, "An issue gets a label");
  expect(dialog.querySelector("textarea")).toBeNull();
  const label = dialog.querySelector<HTMLInputElement>("input[data-agent-trigger-label]")!;
  await act(async () => setValue(label, "p1"));
  await flush();
  const confirmation = dialog.querySelector("[data-agent-trigger-confirmation]")?.textContent ?? "";
  expect(confirmation).toContain("Triage starts when an issue gets the label p1.");
  expect(confirmation).toContain("Anyone who can label issues there can start it.");
  expect(confirmation).toContain("uses your GitHub access");
  expect(dialog.textContent).not.toContain("issues.labeled");
  await act(async () => button(dialog, "Add automation").click());
  await flush();
  const trigger = createdTask(client)!.events.triggers[0];
  expect(trigger.eventTypes).toEqual(["issues.labeled"]);
  expect(trigger.conditions).toContainEqual({ field: "data.label", op: "equals", value: "p1" });
});

test("each trigger row says whose access it runs as and when it last ran; only its owner removes it", async () => {
  const agent = makeAgent({ name: "Triage" });
  const base = {
    status: "active",
    schedule: { type: "manual" },
    visibility: "workspace",
    creatorLocked: false,
    events: {
      triggers: [
        {
          sourceId: GITHUB_SOURCE.id,
          eventTypes: ["pull_request.opened", "pull_request.ready_for_review"],
          conditions: [],
        },
      ],
    },
    agentConfig: { agentId: agent.id },
  };
  const mine = { ...base, id: "task-mine", name: "Mine", ownerSubjectId: "user-me" };
  const adas = { ...base, id: "task-ada", name: "Ada's", ownerSubjectId: "user-ada" };
  // A paused one listed first still shows after the ones that are on.
  const paused = { ...base, id: "task-paused", status: "paused", ownerSubjectId: "user-me" };
  const client = fakeAgentsClient([agent], {
    tasks: [paused, mine, adas],
    eventSources: [GITHUB_SOURCE],
    members: [{ subjectId: "user-ada", subjectLabel: "Ada Berg" }],
    lastRuns: { "task-mine": "2026-11-25T09:00:00.000Z" },
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const all = [...container.querySelectorAll<HTMLElement>("[data-agent-trigger]")];
  expect(all).toHaveLength(3);
  expect(all[2]!.querySelector("[role='switch']")?.getAttribute("aria-checked")).toBe("false");
  const rows = all.slice(0, 2);
  for (const row of rows) {
    expect(row.querySelector("[data-agent-trigger-sentence]")?.textContent).toBe(
      "When a pull request opens",
    );
  }
  const [own, other] = rows as [HTMLElement, HTMLElement];
  expect(own.querySelector("[data-agent-trigger-meta]")?.textContent).toMatch(
    /^Runs as you · last ran /u,
  );
  expect(other.querySelector("[data-agent-trigger-meta]")?.textContent).toBe(
    "Runs as Ada Berg · hasn't run yet",
  );
  // Its owner switches it, and removes it from its ⋯; someone else's is read-only here.
  expect(own.querySelector("[role='switch']")?.hasAttribute("disabled")).toBe(false);
  expect(own.querySelector("[aria-label^='Remove ']")).toBeNull();
  expect(own.querySelector("[aria-label^='More actions for ']")).not.toBeNull();
  const locked = other.querySelector("[role='switch']")!;
  expect(locked.hasAttribute("disabled") || locked.getAttribute("aria-disabled") === "true").toBe(
    true,
  );
  // Its ⋯ is there too, with Remove unavailable and why.
  expect(other.querySelector("[aria-label^='More actions for ']")).not.toBeNull();
  const otherRemove = other.querySelector<HTMLButtonElement>("[role='menuitem']")!;
  expect(otherRemove.disabled).toBe(true);
  expect(otherRemove.textContent).toContain("Only whoever added it can remove it.");
  await removeFromMenu(own, "When a pull request opens");
  expect(client.calls).toContainEqual(["deleteScheduledTask", WORKSPACE_ID, "task-mine"]);
});

test("a paused automation of an agent that needs a repository can't be switched on without one", async () => {
  const agent = makeAgent({ name: "Updater", templateKey: "dependency-updater" });
  const base = {
    status: "paused",
    schedule: { type: "manual" },
    visibility: "workspace",
    creatorLocked: false,
    ownerSubjectId: "user-me",
    agentConfig: { agentId: agent.id },
  };
  // One saved with its own repository, before agents had repositories, can.
  const legacy = {
    ...base,
    id: "task-legacy",
    name: "Legacy",
    agentConfig: {
      agentId: agent.id,
      resources: [{ kind: "repository", uri: "https://github.com/acme/api.git" }],
    },
  };
  // On GitHub events only, a new chat per run.
  const onGitHub = {
    ...base,
    id: "task-events",
    name: "Events",
    runMode: "new_session_per_run",
    events: {
      triggers: [{ sourceId: GITHUB_SOURCE.id, eventTypes: ["issues.labeled"], conditions: [] }],
    },
  };
  const client = fakeAgentsClient([agent], {
    tasks: [{ ...base, id: "task-agent", name: "Agent's" }, legacy, onGitHub],
    eventSources: [GITHUB_SOURCE],
    templates: [
      { ...TRIAGE_TEMPLATE, key: "dependency-updater", setup: { repository: "required" } },
    ],
  });
  const container = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  const rows = [...container.querySelectorAll<HTMLElement>("[data-agent-trigger]")];
  expect(rows).toHaveLength(3);
  const blocked = (row: HTMLElement) => {
    const control = row.querySelector("[role='switch']")!;
    return control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true";
  };
  const [agents, own, events] = rows as [HTMLElement, HTMLElement, HTMLElement];
  expect(blocked(agents)).toBe(true);
  expect(agents.querySelector("[data-agent-trigger-meta]")?.textContent).toContain(
    "needs a repository",
  );
  expect(blocked(own)).toBe(false);
  expect(own.querySelector("[data-agent-trigger-meta]")?.textContent).not.toContain(
    "needs a repository",
  );
  // Each run of a GitHub event opens the repository the event is about.
  expect(blocked(events)).toBe(false);
  await act(async () => mounted!.unmount());
  mounted = null;
  // Sources that can't be read hold nothing back: the server decides.
  client.listEventSources = async () => {
    throw new Error("offline");
  };
  const again = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  await flush();
  for (const row of again.querySelectorAll<HTMLElement>("[data-agent-trigger]")) {
    expect(blocked(row)).toBe(false);
  }
});

test("someone who may not add automations sees triggers but no switch to change, remove or Add automation", async () => {
  const agent = makeAgent({ name: "Triage" });
  const task = {
    id: "task-mine",
    name: "Mine",
    status: "active",
    ownerSubjectId: "user-me",
    schedule: { type: "manual" },
    visibility: "workspace",
    events: { triggers: [{ sourceId: GITHUB_SOURCE.id, eventTypes: ["issues.opened"] }] },
    agentConfig: { agentId: agent.id },
  };
  const client = fakeAgentsClient([agent], { tasks: [task], eventSources: [GITHUB_SOURCE] });
  const container = await render(
    <AgentsTestHost
      context={appContext(client, {
        accessContext: {
          subjectId: "user-me",
          subjectLabel: "Maja",
          workspaceGrants: [],
          accountGrants: [],
        },
      })}
    >
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  const row = container.querySelector<HTMLElement>("[data-agent-trigger]")!;
  expect(row.querySelector("[data-agent-trigger-sentence]")?.textContent).toBe(
    "When an issue opens",
  );
  const locked = row.querySelector("[role='switch']")!;
  expect(locked.hasAttribute("disabled") || locked.getAttribute("aria-disabled") === "true").toBe(
    true,
  );
  expect(row.querySelector("[aria-label^='Remove ']")).toBeNull();
  expect(
    [...container.querySelectorAll("button")].some(
      (b) => b.getAttribute("aria-label") === "Add automation",
    ),
  ).toBe(false);
});

test("the readiness check shows what's missing once, with Finish setup, and no status badge", async () => {
  const agent = makeAgent({ name: "Product analyst" });
  let finished = 0;
  const container = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentPage
        workspaceId={WORKSPACE_ID}
        agentId={agent.id}
        readiness={{ ready: false, missingConnections: ["PostHog"], stepsLeft: 1 }}
        readinessItems={[
          { key: "posthog", label: "PostHog", ready: false, required: true },
          { key: "slack", label: "Slack", ready: false, required: false },
        ]}
        onFinishSetup={() => (finished += 1)}
      />
    </AgentsTestHost>,
  );
  // One column: no status badge repeating the readiness list.
  expect(container.querySelector("[data-agent-status]")).toBeNull();
  const readiness = container.querySelector<HTMLElement>("[data-agent-readiness]")!;
  expect(readiness.textContent).toContain("0 of 1 required ready");
  expect(readiness.querySelector("[data-agent-readiness-item='posthog']")?.textContent).toContain(
    "Missing",
  );
  await act(async () => button(readiness, "Finish setup").click());
  expect(finished).toBe(1);
  await act(async () => mounted!.unmount());
  mounted = null;

  // Ready: no readiness section, and the list row says so too.
  const ready = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentPage
        workspaceId={WORKSPACE_ID}
        agentId={agent.id}
        readiness={{ ready: true, missingConnections: [], stepsLeft: 0 }}
        readinessItems={[{ key: "posthog", label: "PostHog", ready: true, required: true }]}
      />
    </AgentsTestHost>,
  );
  expect(ready.querySelector("[data-agent-readiness]")).toBeNull();
  await act(async () => mounted!.unmount());
  mounted = null;

  const list = await render(
    <AgentsTestHost context={appContext(fakeAgentsClient([agent]))}>
      <AgentsPage
        workspaceId={WORKSPACE_ID}
        readinessOf={() => ({ ready: false, missingConnections: ["PostHog"], stepsLeft: 1 })}
      />
    </AgentsTestHost>,
  );
  expect(list.querySelector("[data-agent-row-status]")?.textContent).toBe("Needs PostHog");
});

const POSTHOG_MISSING = {
  ready: false,
  reason: "Connect PostHog to turn this on.",
  connections: [
    {
      provider: "posthog.com",
      name: "PostHog",
      mcpUrl: null,
      required: true,
      why: "Reads your product analytics.",
      connected: false,
      canConnect: true,
      catalogItemId: null,
    },
  ],
  missing: [
    {
      kind: "connection",
      provider: "posthog.com",
      name: "PostHog",
      reason: "Connect PostHog to turn this on.",
    },
  ],
  requiredConnected: 0,
  requiredTotal: 1,
};

test("the server's readiness check shows on the list row and the agent's page", async () => {
  const agent = makeAgent({ name: "Product analyst", templateKey: "product-analyst" });
  const client = fakeAgentsClient([agent], { readiness: { [agent.id]: POSTHOG_MISSING } });
  const list = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentsPage workspaceId={WORKSPACE_ID} />
    </AgentsTestHost>,
  );
  expect(client.calls).toContainEqual(["getAgentReadiness", WORKSPACE_ID, agent.id]);
  expect(list.querySelector("[data-agent-row-status]")?.textContent).toBe("Needs PostHog");
  await act(async () => mounted!.unmount());
  mounted = null;

  const page = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(page.querySelector("[data-agent-status]")).toBeNull();
  expect(page.querySelector("[data-agent-readiness-item='posthog.com']")?.textContent).toContain(
    "Connect PostHog to turn this on.",
  );
});

test("Finish setup hands the host the agent and its readiness check", async () => {
  const agent = makeAgent({ name: "Optimizer", templateKey: "optimizer" });
  const client = fakeAgentsClient([agent], { readiness: { [agent.id]: POSTHOG_MISSING } });
  const finished: unknown[][] = [];
  const page = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage
        workspaceId={WORKSPACE_ID}
        agentId={agent.id}
        onFinishSetup={(...args) => finished.push(args)}
      />
    </AgentsTestHost>,
  );
  const readiness = page.querySelector<HTMLElement>("[data-agent-readiness]")!;
  await act(async () => button(readiness, "Finish setup").click());
  expect(finished).toHaveLength(1);
  expect((finished[0]![0] as { id: string }).id).toBe(agent.id);
  expect(finished[0]![1]).toEqual(POSTHOG_MISSING);
  // Finishing adds nothing by itself: no agent, no automation.
  expect(
    client.calls.some(
      (call) => call[0] === "createAgentFromTemplate" || call[0] === "createScheduledTask",
    ),
  ).toBe(false);
});

test("an agent with no ready-made setup isn't checked, and is never blocked by another agent", async () => {
  const agent = makeAgent({ name: "Helper" });
  const client = fakeAgentsClient([agent]);
  const page = await render(
    <AgentsTestHost context={appContext(client)}>
      <AgentPage workspaceId={WORKSPACE_ID} agentId={agent.id} />
    </AgentsTestHost>,
  );
  expect(client.calls.some((call) => call[0] === "getAgentReadiness")).toBe(false);
  expect(page.querySelector("[data-agent-readiness]")).toBeNull();
  expect(page.querySelector("[data-agent-status]")).toBeNull();
});
