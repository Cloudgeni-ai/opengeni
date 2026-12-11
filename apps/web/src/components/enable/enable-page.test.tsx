import "@/app-host";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { SetupConnectionState, SetupReadiness } from "@opengeni/sdk";
import workSummary from "../../../../../packages/core/src/app-templates/work-summary.app.json";

/* ----------------------------------------------------------------------------
   Enable against a mocked client: what it shows with nothing, some and
   everything connected, for someone who can't connect, and Turn on through
   to the first message and the suggested first job.
   -------------------------------------------------------------------------- */

const template = {
  key: "dependency-updater",
  name: "Dependency updater",
  description: "Opens one upgrade pull request a week.",
  suggestedTriggers: [{ name: "Every Monday morning", oneClick: true }],
  setup: {
    connections: [],
    repository: "required",
    worksWellWith: "pr-reviewer",
    wontDoWithoutAsking: [
      {
        text: "Merge a pull request",
        permission: "block",
        connector: "github.com",
        tools: ["merge_pull_request"],
      },
    ],
    firstMessage: "Say hello.",
    firstJob: "Open this week's upgrade pull request now.",
  },
};
const partner = { key: "pr-reviewer", name: "PR reviewer", suggestedTriggers: [] };

function connection(overrides: Partial<SetupConnectionState>): SetupConnectionState {
  return {
    provider: "github.com",
    name: "GitHub",
    mcpUrl: null,
    required: true,
    why: "Reads the repository.",
    connected: false,
    canConnect: true,
    catalogItemId: "github",
    connectVia: null,
    ...overrides,
  };
}

function readinessOf(connections: SetupConnectionState[]): SetupReadiness {
  const required = connections.filter((entry) => entry.required);
  const missing = required.filter((entry) => !entry.connected);
  return {
    ready: missing.length === 0,
    reason: missing[0]
      ? missing[0].canConnect
        ? `Connect ${missing[0].name} to turn this on.`
        : `Ask an admin to connect ${missing[0].name}.`
      : null,
    connections,
    missing: missing.map((entry) => ({
      kind: "connection" as const,
      provider: entry.provider,
      name: entry.name,
      reason: "",
    })),
    requiredConnected: required.length - missing.length,
    requiredTotal: required.length,
  };
}

let readiness: SetupReadiness = readinessOf([]);
let agents: unknown[] = [];
let tasks: unknown[] = [];
const agent = {
  id: "agent-1",
  name: "Dependency updater",
  visibility: "workspace",
  viewer: { canEdit: true },
};
const client = {
  listAgentTemplates: mock(async () => [template, partner]),
  getAgentTemplateReadiness: mock(async () => readiness),
  listAgents: mock(async () => agents),
  getAgent: mock(async () => agent),
  listScheduledTasks: mock(async () => tasks),
  listEventSources: mock(async () => [{ id: "source-github", name: "GitHub", kind: "github" }]),
  resumeScheduledTask: mock(async () => ({})),
  createAgentFromTemplate: mock(
    async (_workspaceId: string, _key: string, _request: Record<string, unknown>) => agent,
  ),
  createSession: mock(async () => ({ id: "session-1" })),
  updateAgent: mock(
    async (_workspaceId: string, _agentId: string, request: Record<string, unknown>) => ({
      ...agent,
      repositories: request.repositories,
    }),
  ),
  getGitHubApp: mock(async () => ({ status: "unbound", configured: true, linkUrl: null })),
  requestSetupConnection: mock(async () => ({ status: "requested", adminsAsked: 2 })),
  listAppTemplates: mock(async () => appTemplates),
  listAppPackageStatus: mock(async () => installedApps),
  installAppPackage: mock(async (_workspaceId: string, _request: Record<string, unknown>) => ({
    app: { id: "app-1", status: "active", title: "Work summary" },
    replayed: false,
    notInstalled: [],
  })),
};
let appTemplates: unknown[] = [];
let installedApps: unknown[] = [];
const connectPersonalGitHub = mock(async (_workspaceId: string) => undefined);
const context: Record<string, unknown> = {
  client,
  connectPersonalGitHub,
  workspaces: [{ id: "workspace-a", kind: "shared" }],
  githubStatus: { status: "bound" },
  accessContext: {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["sessions:create"] }],
  },
};
const navigations: unknown[] = [];
const addTrigger = mock(async () => ({ kind: "created", task: { name: "x" } }));

mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("@opengeni/react/app/lib/navigation", () => ({
  useNavigate: () => (options: unknown) => navigations.push(options),
  Link: ({ children }: { children: ReactNode }) => <a href="#link">{children}</a>,
}));
mock.module("@opengeni/react/app/components/agents/agent-trigger-dialog", () => ({
  addAgentSuggestedTrigger: addTrigger,
  agentTriggerSaveError: () => "error",
  agentTriggerRunsAs: () => "Runs as you",
  agentTriggerFullFormState: () => ({}),
  AgentTriggerDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="trigger-dialog" /> : null,
}));
mock.module("sonner", () => ({
  toast: Object.assign(() => undefined, {
    success: mock(() => undefined),
    error: mock(() => undefined),
    info: mock(() => undefined),
    warning: mock(() => undefined),
  }),
}));

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { EnablePage } = await import("./enable-page");

afterAll(() => {
  mock.restore();
  return new Promise<void>((resolve) =>
    setTimeout(() => {
      GlobalRegistrator.unregister();
      resolve();
    }, 50),
  );
});

const repo = (id: number, fullName: string) => ({
  id,
  installationId: 9,
  fullName,
  cloneUrl: `https://github.com/${fullName}.git`,
  defaultBranch: "main",
});

beforeEach(() => {
  context.githubRepos = [repo(1, "acme/api"), repo(2, "acme/web"), repo(3, "acme/docs")];
  readiness = readinessOf([]);
  agents = [];
  tasks = [];
  navigations.length = 0;
  client.createSession.mockClear();
  client.createAgentFromTemplate.mockClear();
  addTrigger.mockClear();
  document.body.innerHTML = "";
});

async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(
  subject: { kind: "agent" | "app"; templateKey: string } = {
    kind: "agent",
    templateKey: "dependency-updater",
  },
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<EnablePage workspaceId="workspace-a" subject={subject} />);
  });
  await settle();
  return { container, root };
}

function turnOnButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>("[data-enable-turn-on]");
  if (!button) throw new Error("no Turn on");
  return button;
}

/** Chooses repositories in Enable's Repositories row. */
async function chooseRepositories(container: HTMLElement, names: string[]) {
  for (const name of names) {
    const add = container.querySelector<HTMLElement>(
      "[data-enable-repository] [aria-label='Add a repository']",
    );
    if (!add) throw new Error("no repository picker");
    await act(async () => add.click());
    await settle();
    const option = [...document.querySelectorAll<HTMLElement>("[role='option']")].find((entry) =>
      entry.textContent?.includes(name),
    );
    if (!option) throw new Error(`no option ${name}`);
    await act(async () => option.click());
    await settle();
  }
}

function row(container: HTMLElement, provider: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-enable-connection="${provider}"]`);
  if (!element) throw new Error(`no ${provider} row`);
  return element;
}

test("nothing connected: every required connection up front, Turn on off with the reason", async () => {
  readiness = readinessOf([
    connection({}),
    connection({ provider: "slack.com", name: "Slack", required: false, catalogItemId: "slack" }),
  ]);
  const { container, root } = await render();
  expect(container.textContent).toContain("0 of 1 required connected");
  expect(row(container, "github.com").textContent).toContain("Required");
  expect(row(container, "slack.com").textContent).toContain("Optional");
  expect(row(container, "github.com").querySelector("button")?.textContent).toBe("Connect");
  expect(container.querySelector("[data-enable-repository]")?.textContent).toContain("Required");
  expect(turnOnButton(container).disabled).toBe(true);
  expect(container.textContent).toContain("Connect GitHub to turn this on.");
  expect(container.textContent).toContain("Merge a pull request");
  expect(container.textContent).toContain("Works well with PR reviewer");
  root.unmount();
});

test("Connect returns to the same step: GitHub gets this page's Connect address", async () => {
  readiness = readinessOf([connection({})]);
  const { container, root } = await render();
  await act(async () => {
    row(container, "github.com").querySelector("button")?.click();
  });
  expect(client.getGitHubApp).toHaveBeenCalledWith("workspace-a", {
    returnPath: "/workspaces/workspace-a/enable?agent=dependency-updater&step=connect",
  });
  root.unmount();
});

test("a member without github:manage connects their own GitHub, not the App", async () => {
  client.getGitHubApp.mockClear();
  readiness = readinessOf([connection({ connectVia: "github_personal" })]);
  const { container, root } = await render();
  await act(async () => {
    row(container, "github.com").querySelector("button")?.click();
  });
  expect(connectPersonalGitHub).toHaveBeenCalledWith("workspace-a");
  expect(client.getGitHubApp).not.toHaveBeenCalled();
  root.unmount();
});

test("a catalog connector opens its Connect page with the way back", async () => {
  readiness = readinessOf([
    connection({ provider: "posthog.com", name: "PostHog", catalogItemId: "item-9" }),
  ]);
  const { container, root } = await render();
  await act(async () => {
    row(container, "posthog.com").querySelector("button")?.click();
  });
  const href = (navigations.at(-1) as { href: string }).href;
  expect(href).toStartWith("/workspaces/workspace-a/plugins?open=item%3Aitem-9&from=");
  expect(decodeURIComponent(href)).toContain("enable?agent=dependency-updater&step=connect");
  root.unmount();
});

test("partly connected: counts what is connected and shows it Connected", async () => {
  readiness = readinessOf([
    connection({ connected: true }),
    connection({ provider: "linear.app", name: "Linear", catalogItemId: "linear" }),
  ]);
  const { container, root } = await render();
  expect(container.textContent).toContain("1 of 2 required connected");
  expect(row(container, "github.com").textContent).toContain("Connected");
  expect(container.textContent).toContain("Connect Linear to turn this on.");
  expect(turnOnButton(container).disabled).toBe(true);
  root.unmount();
});

test("can't connect: Ask an admin asks the admins in their inbox, then says Requested", async () => {
  readiness = readinessOf([connection({ canConnect: false })]);
  client.requestSetupConnection.mockImplementation(async () => ({
    status: "requested",
    adminsAsked: 2,
  }));
  const writeText = mock(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { container, root } = await render();
  expect(container.textContent).toContain("Ask an admin to connect GitHub.");
  const ask = row(container, "github.com").querySelector("button");
  expect(ask?.textContent).toBe("Ask an admin");
  await act(async () => {
    ask?.click();
  });
  await settle();
  expect(client.requestSetupConnection).toHaveBeenCalledWith("workspace-a", {
    provider: "github.com",
    name: "GitHub",
    returnPath: "/workspaces/workspace-a/enable?agent=dependency-updater&step=connect",
  });
  expect(writeText).not.toHaveBeenCalled();
  expect(row(container, "github.com").textContent).toContain("Requested");
  expect(row(container, "github.com").textContent).toContain(
    "Your admins were asked in their inbox.",
  );
  root.unmount();
});

test("can't connect, and admins can't be asked here yet: the link is copied instead", async () => {
  readiness = readinessOf([connection({ canConnect: false })]);
  client.requestSetupConnection.mockImplementation(async () => ({
    status: "unavailable",
    adminsAsked: 0,
  }));
  const writeText = mock(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { container, root } = await render();
  await act(async () => {
    row(container, "github.com").querySelector("button")?.click();
  });
  await settle();
  expect(writeText).toHaveBeenCalledWith(
    expect.stringContaining("/workspaces/workspace-a/enable?agent=dependency-updater&step=connect"),
  );
  expect(row(container, "github.com").textContent).toContain("Link copied");
  root.unmount();
});

test("asked already: the row says Already asked and nothing is copied", async () => {
  readiness = readinessOf([connection({ canConnect: false })]);
  client.requestSetupConnection.mockImplementation(async () => ({
    status: "already_asked",
    adminsAsked: 0,
  }));
  const writeText = mock(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const { container, root } = await render();
  await act(async () => {
    row(container, "github.com").querySelector("button")?.click();
  });
  await settle();
  expect(writeText).not.toHaveBeenCalled();
  expect(row(container, "github.com").textContent).toContain("Already asked");
  root.unmount();
});

test("an older client without the request copies the link straight away", async () => {
  readiness = readinessOf([connection({ canConnect: false })]);
  const request = client.requestSetupConnection;
  (client as { requestSetupConnection?: unknown }).requestSetupConnection = undefined;
  const writeText = mock(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  try {
    const { container, root } = await render();
    await act(async () => {
      row(container, "github.com").querySelector("button")?.click();
    });
    await settle();
    expect(writeText).toHaveBeenCalled();
    expect(row(container, "github.com").textContent).toContain("Link copied");
    root.unmount();
  } finally {
    client.requestSetupConnection = request;
  }
});

test("ready: Turn on adds it, turns on its trigger, says hello and suggests a first job", async () => {
  readiness = readinessOf([connection({ connected: true })]);
  const { container, root } = await render();
  expect(container.textContent).toContain("1 of 1 required connected");
  await chooseRepositories(container, ["acme/web", "acme/api"]);
  expect(turnOnButton(container).disabled).toBe(false);
  await act(async () => {
    turnOnButton(container).click();
  });
  await settle();
  expect(client.createAgentFromTemplate).toHaveBeenCalledWith("workspace-a", "dependency-updater", {
    editAccess: "everyone",
    repositories: [
      { githubRepositoryId: 2, githubInstallationId: 9, fullName: "acme/web", enabled: true },
      { githubRepositoryId: 1, githubInstallationId: 9, fullName: "acme/api", enabled: true },
    ],
  });
  expect(addTrigger).toHaveBeenCalledTimes(1);
  expect(client.createSession).toHaveBeenCalledWith("workspace-a", {
    agentId: "agent-1",
    initialMessage: "Say hello.",
  });
  expect(container.textContent).toContain("Dependency updater is on.");
  const firstJob = container.querySelector<HTMLElement>("[data-enable-first-job]");
  expect(firstJob?.textContent).toContain("Open this week's upgrade pull request now.");
  await act(async () => {
    firstJob?.querySelector("button")?.click();
  });
  await settle();
  expect(client.createSession).toHaveBeenLastCalledWith("workspace-a", {
    agentId: "agent-1",
    initialMessage: "Open this week's upgrade pull request now.",
  });
  expect(navigations.at(-1)).toMatchObject({ params: { sessionId: "session-1" } });
  root.unmount();
});

test("a required Repositories row: Turn on waits for at least one, and says why", async () => {
  readiness = readinessOf([connection({ connected: true })]);
  const { container, root } = await render();
  const repositories = container.querySelector<HTMLElement>("[data-enable-repository]")!;
  expect(repositories.textContent).toContain("Repositories");
  expect(repositories.textContent).toContain("Required");
  expect(turnOnButton(container).disabled).toBe(true);
  expect(container.textContent).toContain("Choose at least one repository.");
  await chooseRepositories(container, ["acme/docs"]);
  expect(turnOnButton(container).disabled).toBe(false);
  expect(container.textContent).not.toContain("Choose at least one repository.");
  root.unmount();
});

test("a paused trigger is resumed rather than added again", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  // Saved with its own repository, before agents had repositories.
  tasks = [
    {
      id: "task-1",
      name: "Dependency updater: Every Monday morning",
      status: "paused",
      agentConfig: {
        agentId: "agent-1",
        resources: [{ kind: "repository", uri: "https://github.com/acme/docs.git" }],
      },
    },
  ];
  const { container, root } = await render();
  await act(async () => {
    turnOnButton(container).click();
  });
  await settle();
  expect(client.resumeScheduledTask).toHaveBeenCalledWith("workspace-a", "task-1");
  expect(addTrigger).not.toHaveBeenCalled();
  // Turning a paused one back on doesn't say hello again.
  expect(client.createSession).not.toHaveBeenCalled();
  root.unmount();
});

test("a paused trigger that runs on the agent's repositories waits for one before it resumes", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  tasks = [
    {
      id: "task-1",
      name: "Dependency updater: Every Monday morning",
      status: "paused",
      agentConfig: { agentId: "agent-1" },
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.resumeScheduledTask.mockClear();
  const { container, root } = await render();
  expect(turnOnButton(container).disabled).toBe(true);
  expect(container.textContent).toContain("Choose at least one repository.");
  await chooseRepositories(container, ["acme/docs"]);
  await act(async () => {
    turnOnButton(container).click();
  });
  await settle();
  expect(client.resumeScheduledTask).toHaveBeenCalledWith("workspace-a", "task-1");
  root.unmount();
});

test("a paused automation started only by GitHub events resumes without the agent's repositories", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  // Each run opens the repository its event is about.
  tasks = [
    {
      id: "task-1",
      name: "Dependency updater: Every Monday morning",
      status: "paused",
      runMode: "new_session_per_run",
      schedule: { type: "manual" },
      agentConfig: { agentId: "agent-1" },
      events: { triggers: [{ sourceId: "source-github", eventTypes: ["issues.labeled"] }] },
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.resumeScheduledTask.mockClear();
  const { container, root } = await render();
  expect(turnOnButton(container).disabled).toBe(false);
  await act(async () => {
    turnOnButton(container).click();
  });
  await settle();
  expect(client.resumeScheduledTask).toHaveBeenCalledWith("workspace-a", "task-1");
  root.unmount();
});

test("its event sources can't be read: a paused GitHub-event automation can still be turned on", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  tasks = [
    {
      id: "task-1",
      name: "Dependency updater: Every Monday morning",
      status: "paused",
      runMode: "new_session_per_run",
      schedule: { type: "manual" },
      agentConfig: { agentId: "agent-1" },
      events: { triggers: [{ sourceId: "source-github", eventTypes: ["issues.labeled"] }] },
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.listEventSources.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  client.resumeScheduledTask.mockClear();
  const { container, root } = await render();
  expect(turnOnButton(container).disabled).toBe(false);
  await act(async () => {
    turnOnButton(container).click();
  });
  await settle();
  expect(client.resumeScheduledTask).toHaveBeenCalledWith("workspace-a", "task-1");
  root.unmount();
});

test("its triggers can't be read: Turn on stays off so it can't add a second one", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  client.listScheduledTasks.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  const { container, root } = await render();
  expect(turnOnButton(container).disabled).toBe(true);
  expect(container.textContent).toContain("Couldn't check its automations.");
  root.unmount();
});

test("in a Personal workspace there is no admin to ask", async () => {
  context.workspaces = [{ id: "workspace-a", kind: "personal" }];
  readiness = readinessOf([connection({ canConnect: false })]);
  const { container, root } = await render();
  expect(row(container, "github.com").querySelector("button")).toBeNull();
  expect(row(container, "github.com").textContent).toContain(
    "Your organization lets only admins connect GitHub.",
  );
  context.workspaces = [{ id: "workspace-a", kind: "shared" }];
  root.unmount();
});

test("Finish later adds it, leaves it off and opens it", async () => {
  const { container, root } = await render();
  const later = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Finish later",
  );
  await act(async () => {
    later?.click();
  });
  await settle();
  expect(client.createAgentFromTemplate).toHaveBeenCalledTimes(1);
  expect(addTrigger).not.toHaveBeenCalled();
  expect(navigations.at(-1)).toMatchObject({ params: { agentId: "agent-1" } });
  root.unmount();
});

test("Finish later keeps the repositories chosen for an agent added earlier, and leaves it off", async () => {
  agents = [{ ...agent, templateKey: "dependency-updater" }];
  tasks = [
    {
      id: "task-1",
      name: "Dependency updater: Every Monday morning",
      status: "paused",
      agentConfig: { agentId: "agent-1" },
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.updateAgent.mockClear();
  client.resumeScheduledTask.mockClear();
  const { container, root } = await render();
  await chooseRepositories(container, ["acme/docs"]);
  const later = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Finish later",
  );
  await act(async () => {
    later?.click();
  });
  await settle();
  expect(client.updateAgent).toHaveBeenCalledTimes(1);
  const request = client.updateAgent.mock.calls[0]![2] as {
    repositories: { fullName: string }[];
  };
  expect(request.repositories.map((repository) => repository.fullName)).toEqual(["acme/docs"]);
  expect(client.createAgentFromTemplate).not.toHaveBeenCalled();
  expect(client.resumeScheduledTask).not.toHaveBeenCalled();
  expect(addTrigger).not.toHaveBeenCalled();
  expect(navigations.at(-1)).toMatchObject({ params: { agentId: "agent-1" } });
  root.unmount();
});

test("Finish later saves a repository chosen again under a reinstalled App", async () => {
  agents = [
    {
      ...agent,
      templateKey: "dependency-updater",
      repositories: [
        {
          fullName: "acme/api",
          githubRepositoryId: 1,
          githubInstallationId: 8,
          defaultBranch: "main",
        },
      ],
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.updateAgent.mockClear();
  client.getAgent.mockImplementationOnce(async () => agents[0] as typeof agent);
  const { container, root } = await render();
  const remove = container.querySelector<HTMLButtonElement>(
    "[data-enable-repository] [aria-label='Remove acme/api']",
  );
  await act(async () => remove?.click());
  await settle();
  await chooseRepositories(container, ["acme/api"]);
  const later = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Finish later",
  );
  await act(async () => {
    later?.click();
  });
  await settle();
  expect(client.updateAgent).toHaveBeenCalledTimes(1);
  const request = client.updateAgent.mock.calls[0]![2] as {
    repositories: { githubRepositoryId: number; githubInstallationId: number }[];
  };
  expect(request.repositories).toEqual([
    expect.objectContaining({ githubRepositoryId: 1, githubInstallationId: 9 }),
  ]);
  root.unmount();
});

test("a repository off on the agent, removed and chosen again, is saved on", async () => {
  agents = [
    {
      ...agent,
      templateKey: "dependency-updater",
      repositories: [
        {
          fullName: "acme/api",
          githubRepositoryId: 1,
          githubInstallationId: 9,
          defaultBranch: "main",
          enabled: false,
        },
      ],
    },
  ];
  readiness = readinessOf([connection({ connected: true })]);
  client.updateAgent.mockClear();
  client.getAgent.mockImplementationOnce(async () => agents[0] as typeof agent);
  const { container, root } = await render();
  const remove = container.querySelector<HTMLButtonElement>(
    "[data-enable-repository] [aria-label='Remove acme/api']",
  );
  await act(async () => remove?.click());
  await settle();
  await chooseRepositories(container, ["acme/api"]);
  const later = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Finish later",
  );
  await act(async () => {
    later?.click();
  });
  await settle();
  expect(client.updateAgent).toHaveBeenCalledTimes(1);
  const request = client.updateAgent.mock.calls[0]![2] as {
    repositories: { githubRepositoryId: number; enabled?: boolean }[];
  };
  expect(request.repositories).toEqual([
    expect.objectContaining({ githubRepositoryId: 1, githubInstallationId: 9, enabled: true }),
  ]);
  root.unmount();
});

test("someone who can't add agents sees why Turn on is off", async () => {
  context.accessContext = { workspaceGrants: [] };
  const { container, root } = await render();
  expect(turnOnButton(container).disabled).toBe(true);
  expect(container.textContent).toContain("Ask an admin to add Dependency updater.");
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["sessions:create"] }],
  };
  root.unmount();
});

test("a ready-made app: its preview, its demo data choice, and Turn on installs its package", async () => {
  const withDemo = {
    ...workSummary,
    package: { ...workSummary.package, demoData: { sqlRows: { entries: [{ title: "Shipped" }] } } },
  };
  appTemplates = [withDemo];
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["artifacts:publish"] }],
  };
  client.installAppPackage.mockClear();
  const { container, root } = await render({ kind: "app", templateKey: "work-summary" });
  // How it looks before anything is added, and what it adds.
  expect(container.querySelector("[data-app-template-preview] iframe")).not.toBeNull();
  expect(container.textContent).toContain("Adds Work summary to Apps.");
  expect(client.installAppPackage).not.toHaveBeenCalled();
  const demo = container.querySelector<HTMLInputElement>("input[type='checkbox']")!;
  await act(async () => demo.click());
  await act(async () => turnOnButton(container).click());
  await settle();
  // One install path: the ready-made app's own key, demo data as chosen.
  expect(client.installAppPackage).toHaveBeenCalledTimes(1);
  expect(client.installAppPackage.mock.calls[0]?.[1]).toMatchObject({
    idempotencyKey: "ready-made:work-summary",
    demoData: false,
  });
  expect(container.textContent).toContain("Work summary is ready.");
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["sessions:create"] }],
  };
  appTemplates = [];
  root.unmount();
});

test("a ready-made app already added here: it offers Open app and never installs again", async () => {
  appTemplates = [workSummary];
  installedApps = [
    {
      appId: "app-7",
      title: "Work summary",
      packageId: workSummary.package.packageId,
      packageVersion: workSummary.package.packageVersion,
      archived: false,
      customized: false,
      skills: [],
      automations: [],
      previous: null,
      update: null,
    },
  ];
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["artifacts:publish"] }],
  };
  client.installAppPackage.mockClear();
  navigations.length = 0;
  const { container, root } = await render({ kind: "app", templateKey: "work-summary" });
  expect(container.textContent).toContain("Work summary is ready.");
  const open = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Open app",
  )!;
  await act(async () => open.click());
  expect(navigations).toContainEqual(
    expect.objectContaining({ params: expect.objectContaining({ appId: "app-7" }) }),
  );
  expect(client.installAppPackage).not.toHaveBeenCalled();
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["sessions:create"] }],
  };
  appTemplates = [];
  installedApps = [];
  root.unmount();
});

test("a retired ready-made app: a saved link opens the copy added here, or says it's no longer offered", async () => {
  // An older first-run sidebar linked Feedback board, which isn't offered anymore.
  appTemplates = [workSummary];
  installedApps = [
    {
      appId: "app-9",
      title: "Feedback board",
      packageId: "4e8b2d6f-3a1c-8b97-8c45-7f0e1d3a9b62",
      packageVersion: "1.0.0",
      archived: false,
      customized: false,
      skills: [],
      automations: [],
      previous: null,
      update: null,
    },
  ];
  client.installAppPackage.mockClear();
  navigations.length = 0;
  let view = await render({ kind: "app", templateKey: "feedback-board" });
  expect(view.container.textContent).toContain("Feedback board is ready.");
  const open = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Open app",
  )!;
  await act(async () => open.click());
  expect(navigations).toContainEqual(
    expect.objectContaining({ params: expect.objectContaining({ appId: "app-9" }) }),
  );
  view.root.unmount();
  // Not added here: it names the app and says so; nothing installs.
  installedApps = [];
  view = await render({ kind: "app", templateKey: "feedback-board" });
  expect(view.container.textContent).toContain("Feedback board is no longer offered.");
  expect(view.container.textContent).not.toContain("feedback-board");
  expect(client.installAppPackage).not.toHaveBeenCalled();
  view.root.unmount();
  appTemplates = [];
});

test("a ready-made app: Turn on stays off until it is known whether the app is already here", async () => {
  appTemplates = [workSummary];
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["artifacts:publish"] }],
  };
  let release: (apps: unknown[]) => void = () => undefined;
  client.listAppPackageStatus.mockImplementationOnce(
    () => new Promise<unknown[]>((resolve) => (release = resolve)),
  );
  client.installAppPackage.mockClear();
  const { container, root } = await render({ kind: "app", templateKey: "work-summary" });
  expect(
    container.querySelector<HTMLButtonElement>("[data-enable-turn-on]")?.disabled ?? true,
  ).toBe(true);
  await act(async () => release([]));
  await settle();
  expect(turnOnButton(container).disabled).toBe(false);
  context.accessContext = {
    workspaceGrants: [{ workspaceId: "workspace-a", permissions: ["sessions:create"] }],
  };
  appTemplates = [];
  root.unmount();
});
