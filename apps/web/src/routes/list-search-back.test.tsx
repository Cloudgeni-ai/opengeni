// Apps and Capabilities: a search survives opening something from its
// results and coming back, by the browser's Back or the page's own back link.
import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";

import workSummary from "../../../../packages/core/src/app-templates/work-summary.app.json";

// A second ready-made app, so a search can hide one and keep the other.
const incidentLog = {
  ...workSummary,
  key: "incident-log",
  name: "Incident log",
  description: "Incidents and what was done about them.",
};

GlobalRegistrator.register({ url: "https://app.example.test" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const workspaceId = "11111111-1111-4111-8111-111111111111";
const accountId = "99999999-9999-4999-8999-999999999999";
const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
const app = (id: string, title: string, updated: number) => ({
  kind: "site",
  id,
  title,
  status: "active",
  visibility: "workspace_shared",
  createdAt: day(updated + 3),
  updatedAt: day(updated),
  pinned: false,
  sourceSessionId: null,
  versionId: null,
});
const apps = [
  app("a1111111-1111-4111-8111-111111111111", "Work summary", 0),
  app("a2222222-2222-4222-8222-222222222222", "Issue tracker", 2),
  app("a3333333-3333-4333-8333-333333333333", "Launch checklist", 5),
];
const capability = (id: string, name: string, description: string, domain: string) => ({
  id: `mcp:${id}`,
  kind: "mcp",
  source: "registry",
  name,
  description,
  category: "productivity",
  tags: [],
  homepageUrl: `https://${domain}`,
  endpointUrl: `https://mcp.${domain}/mcp`,
  installUrl: null,
  authModel: "oauth",
  providerDomain: domain,
  surfaceType: "mcp",
  transport: "streamable_http",
  mcpUrl: `https://mcp.${domain}/mcp`,
  authKind: "oauth",
  credentialFacts: [],
  tier: "reviewed",
  provenance: null,
  logoAssetPath: null,
  importBatchId: null,
  stale: false,
  staleAt: null,
  tools: [],
  runtime: { available: true, notes: null },
  lifecycle: { status: "available", readiness: "needs_setup", detail: null, managedBy: null },
  actions: ["enable", "inspect"],
  enabled: false,
  enabledReason: null,
  connectionRef: null,
  metadata: { curation: { curated: true, featured: true, official: true } },
});
const capabilities = [
  capability("notion", "Notion", "Pages and notes.", "notion.so"),
  capability("linear", "Linear", "Projects and issues.", "linear.app"),
  capability("sentry", "Sentry", "Errors and performance.", "sentry.io"),
];

// Everything the pages read that this test doesn't describe answers "nothing".
const known: Record<string, unknown> = {
  listCapabilities: async () => ({ items: capabilities }),
  listScheduledTasks: async () => [],
  listOwnConnectionAccounts: async () => [],
  listSessionPage: async () => ({ pinned: [], sessions: [], nextCursor: null }),
  listScheduledTaskAccessAttention: async () => [],
  listAgents: async () => [],
  listAgentTemplates: async () => [],
  listLibrarySkills: async () => [
    { id: "notes", name: "Release notes", enabled: true, metadata: {} },
  ],
  listConnections: async () => [],
  connectTransport: () => ({ catalog: async () => [] }),
  tools: { forWorkspace: () => ({}) },
  listArtifactCatalog: async (_workspace: string, options: { q?: string } = {}) => {
    const q = (options.q ?? "").toLowerCase();
    return { items: apps.filter((each) => each.title.toLowerCase().includes(q)), nextCursor: null };
  },
  listAppPackageStatus: async () => [],
  listAppTemplates: async () => [workSummary, incidentLog],
  catalogAssetUrl: () => "",
};
const client = new Proxy(known, {
  get: (target, key) =>
    typeof key === "string" && key in target
      ? target[key]
      : key === "then"
        ? undefined
        : async () => null,
});
const context = {
  client,
  accessKeyVersion: 0,
  busy: false,
  githubStatus: {
    configured: false,
    status: "unconfigured",
    setupMode: "platform",
    appId: null,
    clientId: null,
    appSlug: null,
    installUrl: null,
    linkUrl: null,
    installations: [],
  },
  githubRepos: [],
  githubCatalogReady: true,
  personalGitHubRepositories: [],
  personalGitHubCatalogReady: true,
  current: null,
  workspaces: [{ id: workspaceId, accountId, name: "Acme", kind: "shared", settings: {} }],
  clientConfig: {
    fileUploads: { enabled: false },
    features: {},
    mcpServers: [],
    defaultSandboxBackend: "none",
    eventTriggers: { enabled: false },
  },
  workspaceCapabilityCatalog: [],
  workspaceDefaultToolIds: [],
  selectedCapabilityToolIds: new Set<string>(),
  managedSelfContext: null,
  accessContext: {
    mode: "managed",
    subjectId: "person",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId,
        accountId,
        subjectId: "person",
        permissions: [
          "sessions:create",
          "scheduled_tasks:manage",
          "sessions:read",
          "artifacts:read",
          "artifacts:publish",
          "capabilities:manage",
          "connections:read",
          "connections:write",
          "workspace:read",
        ],
      },
    ],
  },
};
const contextProxy = new Proxy(context as Record<string, unknown>, {
  get: (target, key) =>
    typeof key === "string" && key in target
      ? target[key]
      : typeof key === "string" &&
          /^(refresh|connect|disconnect|reconnect|save|search|start|update|revalidate)/.test(key)
        ? async () => null
        : undefined,
});
const AppContextModule = await import("@opengeni/react/app/app-context");
mock.module("@opengeni/react/app/app-context", () => ({
  ...AppContextModule,
  useAppContext: () => contextProxy,
}));

mock.module("@opengeni/react/app/lib/use-workspace-machines", () => ({
  useWorkspaceMachines: () => ({ machines: [], loading: false }),
}));

mock.module("@/components/schedules/schedule-composer", () => ({ ComposerField: () => null }));
const { mountListRoutes, settle } = await import("@/lib/list-search-test-router");
const { AppsRoute } = await import("@opengeni/react/app/routes/apps");
const { TooltipProvider } = await import("@opengeni/react/ui/tooltip");
const { EnableRoute } = await import("./enable");
const { CapabilitiesRoute } = await import("./capabilities");
const { AutomationsRoute, AutomationFormRoute, EventSourcesRoute, EventSourceNewRoute } =
  await import("./automations");
const { parseReturnTo, returnToOf } = await import("@opengeni/react/app/lib/return-to");
const { ExternalKnowledge } = await import("@/components/knowledge/external-knowledge");
const { enableHref, parseEnableSearch } = await import("@/components/enable/enable-subject");
const { useNavigate, useLocation } = await import("@opengeni/react/app/lib/navigation");
const { WindowBarPageTitle } = await import("@opengeni/react/app/components/window-bar");
const { useWindowBarTitle } = await import("@opengeni/react/ui/window-bar-title");
const { workspaceSectionCrumb } = await import("@/components/rail/section-crumb");
const { useArtifactsBackLink } =
  await import("@opengeni/react/app/components/artifacts/artifact-page-chrome");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

function Apps() {
  const navigate = useNavigate();
  return (
    <TooltipProvider>
      <AppsRoute
        workspaceId={workspaceId}
        onChooseReadyMade={(templateKey) =>
          void navigate({ href: enableHref(workspaceId, { kind: "app", templateKey }) })
        }
      />
    </TooltipProvider>
  );
}
function Enable() {
  const location = useLocation();
  return <EnableRoute workspaceId={workspaceId} search={parseEnableSearch(location.search)} />;
}
// An opened app as the macOS app shows it: its name in the window bar, after
// the section crumb the shell draws ("Apps › Issue tracker").
function OpenedAppTitle() {
  useWindowBarTitle("Issue tracker", false, { copyable: true });
  return <p>Inside the app</p>;
}
function OpenedAppInWindowBar() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <WindowBarPageTitle
      enabled
      section={workspaceSectionCrumb(pathname, workspaceId, (options) => void navigate(options))}
    >
      <OpenedAppTitle />
    </WindowBarPageTitle>
  );
}
// An app's page opened from a chat: its address names only its kind.
function AppFromChat() {
  const back = useArtifactsBackLink(workspaceId, undefined, { kind: "site" });
  return (
    <a href={back.href} onClick={back.onClick}>
      {back.label}
    </a>
  );
}
function Capabilities() {
  const { section } = useLocation().search;
  return (
    <TooltipProvider>
      <CapabilitiesRoute
        workspaceId={workspaceId}
        {...(section === "skills" || section === "ready-made" ? { initialSection: section } : {})}
      />
    </TooltipProvider>
  );
}
const appsRoutes = [
  { path: "/workspaces/$workspaceId/apps", render: () => <Apps /> },
  { path: "/workspaces/$workspaceId/apps/$appId", render: () => <h1>App page</h1> },
  { path: "/workspaces/$workspaceId/enable", render: () => <Enable /> },
];
const appsUrl = `/workspaces/${workspaceId}/apps`;

function button(container: ParentNode, name: RegExp) {
  const found = [...container.querySelectorAll<HTMLElement>("button, a")].find((each) =>
    name.test(each.getAttribute("aria-label") ?? each.textContent ?? ""),
  );
  if (!found) throw new Error(`Missing ${String(name)}`);
  return found;
}

test("Apps: browser Back from an opened app shows the same search and results", async () => {
  const view = await mountListRoutes(appsRoutes, appsUrl);
  try {
    await view.type("issue");
    expect(view.search().get("q")).toBe("issue");
    expect(view.text()).toContain("Issue tracker");
    expect(view.text()).not.toContain("Launch checklist");
    await view.leave(`/workspaces/${workspaceId}/apps/${apps[1]!.id}`);
    expect(view.text()).toContain("App page");
    await view.back();
    expect(view.searchbox()?.value).toBe("issue");
    expect(view.text()).toContain("Issue tracker");
    expect(view.text()).not.toContain("Launch checklist");
  } finally {
    await view.unmount();
  }
});

test("Apps: the window bar's Apps crumb from an opened app returns to the search", async () => {
  const view = await mountListRoutes(
    [
      { path: "/workspaces/$workspaceId/apps", render: () => <Apps /> },
      { path: "/workspaces/$workspaceId/apps/$appId/$", render: () => <OpenedAppInWindowBar /> },
    ],
    appsUrl,
  );
  try {
    await view.type("issue");
    expect(view.text()).not.toContain("Launch checklist");
    // Open the app from the results, as a person clicks it.
    const row = [...view.container.querySelectorAll<HTMLAnchorElement>("a[href]")].find((each) =>
      each.getAttribute("href")?.endsWith(`/apps/${apps[1]!.id}`),
    );
    if (!row) throw new Error("Missing the app's row");
    await act(async () => row.click());
    await settle(5);
    expect(view.text()).toContain("Inside the app");
    // The bar's trail, not the browser's Back.
    await act(async () => button(view.container, /^\s*Apps\s*$/).click());
    await settle(5);
    expect(view.router.state.location.pathname).toBe(appsUrl);
    expect(view.search().get("q")).toBe("issue");
    expect(view.searchbox()?.value).toBe("issue");
    expect(view.text()).toContain("Issue tracker");
    expect(view.text()).not.toContain("Launch checklist");

    // The sidebar's Apps entry still opens the list fresh.
    await view.leave(appsUrl);
    expect(view.searchbox()?.value).toBe("");
    expect(view.text()).toContain("Launch checklist");
  } finally {
    await view.unmount();
  }
});

test("Apps: an app opened from a chat goes back to the Apps search left in this tab", async () => {
  const view = await mountListRoutes(
    [
      { path: "/workspaces/$workspaceId/apps", render: () => <Apps /> },
      { path: "/workspaces/$workspaceId/apps/$appId", render: () => <AppFromChat /> },
    ],
    appsUrl,
  );
  try {
    await view.type("issue");
    await view.leave(`/workspaces/${workspaceId}/apps/${apps[1]!.id}`);
    await act(async () => button(view.container, /^\s*Apps\s*$/).click());
    await settle(5);
    expect(view.router.state.location.pathname).toBe(appsUrl);
    expect(view.search().get("q")).toBe("issue");
    expect(view.text()).not.toContain("Launch checklist");
  } finally {
    await view.unmount();
  }
});

test("Apps: Enable's back link returns to the search and its Ready-made matches", async () => {
  const view = await mountListRoutes(appsRoutes, appsUrl);
  try {
    await view.type("incident");
    expect(view.text()).toContain("Incident log");
    expect(view.text()).not.toContain("Work summary");
    await act(async () => button(view.container, /Set up Incident log/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(`/workspaces/${workspaceId}/enable`);
    // The page's own "← Apps", not the browser's Back.
    await act(async () => button(view.container, /^\s*Apps\s*$/).click());
    await settle(5);
    expect(view.router.state.location.pathname).toBe(appsUrl);
    expect(view.search().get("q")).toBe("incident");
    expect(view.searchbox()?.value).toBe("incident");
    expect(view.text()).toContain("Incident log");
    expect(view.text()).not.toContain("Work summary");
  } finally {
    await view.unmount();
  }
});

test("Capabilities: Back after leaving, and switching tabs, keep the search and results", async () => {
  const view = await mountListRoutes(
    [
      {
        path: "/workspaces/$workspaceId/plugins",
        render: () => <Capabilities />,
      },
    ],
    `/workspaces/${workspaceId}/plugins`,
  );
  try {
    expect(view.text()).toContain("Notion");
    await view.type("lin");
    expect(view.search().get("q")).toBe("lin");
    expect(view.text()).toContain("Linear");
    expect(view.text()).not.toContain("Notion");
    await view.leave();
    await view.back();
    expect(view.searchbox()?.value).toBe("lin");
    expect(view.text()).toContain("Linear");
    expect(view.text()).not.toContain("Notion");

    // Switching tabs and back keeps the search too.
    await act(async () => button(view.container, /^Skills$/).click());
    await settle();
    expect(view.search().get("section")).toBe("skills");
    expect(view.search().get("q")).toBe("lin");
    await act(async () => button(view.container, /^Connections$/).click());
    await settle();
    expect(view.searchbox()?.value).toBe("lin");
    expect(view.text()).not.toContain("Notion");
  } finally {
    await view.unmount();
  }
});

const knowledge = `/workspaces/${workspaceId}/state`;
const externalUrl = `${knowledge}?view=external`;
const plugins = `/workspaces/${workspaceId}/plugins`;
function Automations() {
  const returnTo = returnToOf(parseReturnTo(useLocation().search));
  return (
    <TooltipProvider>
      <AutomationsRoute workspaceId={workspaceId} returnTo={returnTo} />
    </TooltipProvider>
  );
}
const sourceRoutes = [
  {
    path: "/workspaces/$workspaceId/automations/new",
    render: () => (
      <TooltipProvider>
        <AutomationFormRoute workspaceId={workspaceId} mode={{ kind: "create" }} />
      </TooltipProvider>
    ),
  },
  { path: "/workspaces/$workspaceId/automations", render: () => <Automations /> },
  {
    path: "/workspaces/$workspaceId/state",
    render: () => <ExternalKnowledge workspaceId={workspaceId} />,
  },
  { path: "/workspaces/$workspaceId/plugins", render: () => <Capabilities /> },
];

test("Browse all capabilities keeps a way back to External knowledge on the list", async () => {
  const view = await mountListRoutes(sourceRoutes, externalUrl);
  try {
    await act(async () => button(view.container, /Browse all capabilities/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(plugins);
    expect(view.search().get("open")).toBeNull();
    expect(view.text()).toContain("External knowledge");
    await act(async () => button(view.container, /^Skills$/).click());
    await settle();
    expect(view.search().get("section")).toBe("skills");
    await act(async () => button(view.container, /^External knowledge$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");

    await view.leave(plugins);
    expect(view.text()).not.toContain("External knowledge");
    await view.leave(`${plugins}?from=//example.org&fromLabel=External+knowledge`);
    expect(view.text()).not.toContain("External knowledge");
  } finally {
    await view.unmount();
  }
});

test("Automations keeps the External knowledge link on its list and when returning to Connections", async () => {
  const view = await mountListRoutes(sourceRoutes, externalUrl);
  try {
    await act(async () => button(view.container, /Browse all capabilities/).click());
    await settle();
    await act(async () => button(view.container, /^Automations$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(`/workspaces/${workspaceId}/automations`);
    expect(view.search().get("from")).toBe(externalUrl);
    await act(async () => button(view.container, /^External knowledge$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");

    await view.back();
    await act(async () => button(view.container, /^Connections$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(plugins);
    await act(async () => button(view.container, /^External knowledge$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");
  } finally {
    await view.unmount();
  }
});

test("New automation Back and Cancel both restore the External knowledge link", async () => {
  const view = await mountListRoutes(sourceRoutes, externalUrl);
  try {
    await act(async () => button(view.container, /Browse all capabilities/).click());
    await settle();
    await act(async () => button(view.container, /^Automations$/).click());
    await settle();
    const list = `/workspaces/${workspaceId}/automations`;
    for (const back of [/^Automations$/, /^Cancel$/]) {
      await act(async () => button(view.container, /^New automation$/).click());
      await settle();
      expect(view.router.state.location.pathname).toBe(`${list}/new`);
      expect(view.search().has("from")).toBe(false);
      await act(async () => button(view.container, back).click());
      await settle();
      expect(view.router.state.location.pathname).toBe(list);
      expect(view.search().get("from")).toBe(externalUrl);
      expect(view.search().get("fromLabel")).toBe("External knowledge");
    }
    await act(async () => button(view.container, /^External knowledge$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");
  } finally {
    await view.unmount();
  }
});

test("Connect GitHub from an event source keeps the way back to External knowledge", async () => {
  context.clientConfig.eventTriggers.enabled = true;
  known.listEventSources = async () => [];
  known.getGitHubApp = async () => ({ status: "unbound" });
  function NewSource() {
    const { kind } = useLocation().search;
    return (
      <TooltipProvider>
        <EventSourceNewRoute
          workspaceId={workspaceId}
          kind={typeof kind === "string" ? kind : undefined}
        />
      </TooltipProvider>
    );
  }
  const view = await mountListRoutes(
    [
      ...sourceRoutes,
      {
        path: "/workspaces/$workspaceId/automations/sources",
        render: () => (
          <TooltipProvider>
            <EventSourcesRoute workspaceId={workspaceId} />
          </TooltipProvider>
        ),
      },
      { path: "/workspaces/$workspaceId/automations/sources/new", render: () => <NewSource /> },
    ],
    externalUrl,
  );
  try {
    async function click(label: RegExp) {
      await act(async () => button(view.container, label).click());
      await settle();
    }
    await click(/Browse all capabilities/);
    await click(/^Automations$/);
    await act(async () => {
      button(view.container, /More automation actions/).dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0 }),
      );
    });
    await settle();
    const sources = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.trim() === "Event sources",
    );
    if (!sources) throw new Error("Missing Event sources");
    await act(async () => sources.click());
    await settle();
    await click(/^Add a source$/);
    await click(/GitHub/);
    await click(/^Connect GitHub$/);
    expect(view.router.state.location.pathname).toBe(plugins);
    expect(view.search().get("open")).toBe("integration:github");
    expect(view.search().get("from")).toBe(externalUrl);
    expect(view.search().get("fromLabel")).toBe("External knowledge");
    await click(/^External knowledge$/);
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");
  } finally {
    await view.unmount();
    context.clientConfig.eventTriggers.enabled = false;
    delete known.listEventSources;
    delete known.getGitHubApp;
  }
});

test("opening an added Ready-made skill keeps the way back to External knowledge", async () => {
  const view = await mountListRoutes(sourceRoutes, externalUrl);
  try {
    await act(async () => button(view.container, /Browse all capabilities/).click());
    await settle();
    await act(async () => button(view.container, /^Ready-made$/).click());
    await settle();
    await act(async () => button(view.container, /Release notes/).click());
    await settle();
    expect(view.search().get("section")).toBe("skills");
    await act(async () => button(view.container, /^External knowledge$/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");
  } finally {
    await view.unmount();
  }
});

function sourceCatalog() {
  const atlassian = (id: string, url: string) => ({
    ...capability(id, "Confluence", "Pages and spaces.", "atlassian.com"),
    endpointUrl: url,
    mcpUrl: url,
  });
  return {
    items: [
      atlassian("current", "https://mcp.atlassian.com/v2/mcp?tools=all"),
      atlassian("legacy", "https://mcp.atlassian.com/v1/mcp/authv2"),
      capability("notion", "Notion", "Pages and notes.", "notion.so"),
    ],
  };
}

test("Confluence Back distinguishes direct setup from an option opened through its provider", async () => {
  const previousCatalog = known.listCapabilities;
  known.listCapabilities = async () => sourceCatalog();
  const previousUrl = window.location.href;
  const view = await mountListRoutes(sourceRoutes, externalUrl);
  try {
    await act(async () => button(view.container, /^Connect Confluence$/).click());
    await settle();
    expect(view.search().get("open")).toBe("item:mcp:current");
    await act(async () => button(view.container, /External knowledge/).click());
    await settle();
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");

    // Keep the browser address in sync with the memory router for the
    // catalog's in-page navigation, which also reads window.location.
    async function clickCatalog(label: RegExp) {
      window.history.replaceState(null, "", view.router.state.location.href);
      await act(async () => button(view.container, label).click());
      await settle();
    }
    await clickCatalog(/Browse all capabilities/);
    await clickCatalog(/Jira & Confluence/);
    expect(view.search().get("open")).toBe("service:atlassian");
    await clickCatalog(/Let agents work in Jira and Confluence/);
    expect(view.search().get("open")).toMatch(/^item:mcp:/);
    await clickCatalog(/^Jira & Confluence$/);
    expect(view.search().get("open")).toBe("service:atlassian");
    await clickCatalog(/^Capabilities$/);
    expect(view.search().has("open")).toBe(false);

    // A single-option row goes back to the list without reopening the provider.
    await clickCatalog(/Notion/);
    expect(view.search().get("open")).toBe("item:mcp:notion");
    await clickCatalog(/^Capabilities$/);
    expect(view.search().has("open")).toBe(false);
    await clickCatalog(/^External knowledge$/);
    expect(view.router.state.location.pathname).toBe(knowledge);
    expect(view.search().get("view")).toBe("external");

    const direct = `${plugins}?open=item:mcp:current`;
    window.history.replaceState(null, "", direct);
    await view.leave(direct);
    await act(async () => button(view.container, /Jira & Confluence/).click());
    await settle();
    expect(view.search().get("open")).toBe("service:atlassian");
  } finally {
    await view.unmount();
    window.history.replaceState(null, "", previousUrl);
    known.listCapabilities = previousCatalog;
  }
});

for (const parent of ["provider", "list", null, "unknown"]) {
  test(`Successful OAuth returns through the ${parent ?? "direct"} setup path`, async () => {
    const previousUrl = window.location.href;
    const previousCatalog = known.listCapabilities;
    known.listCapabilities = async () => sourceCatalog();
    const enable = mock(async () => undefined);
    known.enableCapability = enable;
    const item = parent === "list" ? "mcp:notion" : "mcp:current";
    const params = new URLSearchParams({
      open: `item:${item}`,
      connect_item: item,
      integration_oauth: "success",
      connectionId: `connection-${parent}`,
      providerDomain: parent === "list" ? "notion.so" : "atlassian.com",
      from: externalUrl,
      fromLabel: "External knowledge",
    });
    if (parent) params.set("catalogParent", parent);
    const url = `${plugins}?${params}`;
    window.history.replaceState(null, "", url);
    const view = await mountListRoutes(sourceRoutes, url);
    try {
      await settle();
      expect(enable).toHaveBeenCalledTimes(1);
      expect(view.search().has("integration_oauth")).toBe(false);
      if (parent === "provider" || parent === "list") {
        expect(view.search().get("open")).toBe(`item:${item}`);
        if (parent === "provider") {
          await act(async () => button(view.container, /^Jira & Confluence$/).click());
          await settle();
          expect(view.search().get("open")).toBe("service:atlassian");
          window.history.replaceState(null, "", view.router.state.location.href);
        }
        await act(async () => button(view.container, /^Capabilities$/).click());
        await settle();
        expect(view.search().has("open")).toBe(false);
        await act(async () => button(view.container, /^External knowledge$/).click());
        await settle();
      }
      expect(view.router.state.location.pathname).toBe(knowledge);
      expect(view.search().get("view")).toBe("external");
    } finally {
      await view.unmount();
      window.history.replaceState(null, "", previousUrl);
      known.listCapabilities = previousCatalog;
      delete known.enableCapability;
    }
  });
}
