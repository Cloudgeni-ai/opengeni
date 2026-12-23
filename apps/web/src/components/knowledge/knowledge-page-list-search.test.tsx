// The Library's search survives opening an entry and coming back, by the
// browser's Back, the entry's "← Knowledge" link, or leaving the page.
import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { KnowledgeEntryListRequest } from "@opengeni/sdk";
import { act } from "react";

GlobalRegistrator.register({ url: "https://app.example.test" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workspaceId = "00000000-0000-4000-8000-000000000001";
const accountId = "00000000-0000-4000-8000-000000000002";
function summary(id: string, title: string) {
  return {
    id,
    scope: "workspace",
    version: 1,
    publishedRevisionId: `${id.slice(0, -3)}999`,
    latestRevisionId: `${id.slice(0, -3)}999`,
    archived: false,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-20T00:00:00.000Z",
    excerpts: [],
    revision: {
      id: `${id.slice(0, -3)}999`,
      title,
      kind: "decision",
      preview: "",
      groupIds: [],
      sourceKind: null,
    },
  };
}
const entries = [
  summary("00000000-0000-4000-8000-000000000010", "Deploys need a second reviewer"),
  summary("00000000-0000-4000-8000-000000000020", "Invoices go out on the first"),
];
const known: Record<string, unknown> = {
  listKnowledgeEntries: mock(async (_workspace: string, request: KnowledgeEntryListRequest) => ({
    entries: entries.filter((entry) =>
      entry.revision.title.toLowerCase().includes((request.query ?? "").toLowerCase()),
    ),
    nextCursor: null,
  })),
};
// Everything else the page reads (review, learning, instructions) is unavailable here.
const client = new Proxy(known, {
  get: (target, key) =>
    typeof key === "string" && key in target
      ? target[key]
      : key === "then"
        ? undefined
        : async () => {
            throw new Error(`${String(key)} isn't part of this test`);
          },
});
const context = {
  client,
  workspaces: [{ id: workspaceId, accountId, name: "Acme", kind: "shared", settings: {} }],
  managedSelfContext: null,
  clientConfig: { fileUploads: { enabled: false }, features: {} },
  accessContext: {
    mode: "managed",
    subjectId: "person",
    accountGrants: [],
    workspaceGrants: [
      { workspaceId, accountId, subjectId: "person", permissions: ["workspace:read"] },
    ],
  },
  captureWorkspaceInvocation: () => ({}),
  ownsWorkspaceInvocation: () => true,
};
const AppContextModule = await import("@opengeni/react/app/app-context");
mock.module("@opengeni/react/app/app-context", () => ({
  ...AppContextModule,
  useAppContext: () => context,
}));

const { mountListRoutes, settle } = await import("@/lib/list-search-test-router");
const { useLocation } = await import("@opengeni/react/app/lib/navigation");
const { KnowledgePage } = await import("./knowledge-page");
const { parseKnowledgeSearch } = await import("./knowledge-navigation");
const { TooltipProvider } = await import("@opengeni/react/ui/tooltip");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

function Knowledge() {
  const location = useLocation();
  return (
    <TooltipProvider>
      <KnowledgePage workspaceId={workspaceId} search={parseKnowledgeSearch(location.search)} />
    </TooltipProvider>
  );
}
const routes = [{ path: "/workspaces/$workspaceId/state", render: () => <Knowledge /> }];
const statePath = `/workspaces/${workspaceId}/state`;

/** Waits up to five seconds: parts of the page load their code when they open. */
async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!check() && Date.now() < deadline) await settle(1);
}

test("Knowledge previews a new curator and reopens the installed agent after Add", async () => {
  const permissions = context.accessContext.workspaceGrants[0]!.permissions;
  permissions.push("sessions:create");
  const agents: { id: string; templateKey: string; viewer: { canEdit: boolean } }[] = [];
  known.listAgents = async () => agents;
  const view = await mountListRoutes(
    [
      ...routes,
      {
        path: "/workspaces/$workspaceId/agents/ready-made/$templateKey",
        render: () => <div>Preview</div>,
      },
      { path: "/workspaces/$workspaceId/agents/$agentId", render: () => <div>Agent</div> },
    ],
    statePath,
  );
  async function curatorItem(label: string) {
    const trigger = view.container.querySelector('button[aria-label="More knowledge actions"]')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    const item = () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
        (each) => each.textContent?.trim() === label,
      );
    await waitFor(() => !!item());
    const match = item();
    if (!match) throw new Error(`Missing ${label} in ${document.body.textContent}`);
    return match;
  }
  try {
    const preview = await curatorItem("Preview Knowledge curator");
    await act(async () => preview.click());
    const base = `/workspaces/${workspaceId}/agents`;
    expect(view.router.state.location.pathname).toBe(`${base}/ready-made/knowledge-curator`);

    // Simulate adding the template, then returning to Knowledge.
    agents.push({ id: "installed", templateKey: "knowledge-curator", viewer: { canEdit: true } });
    await view.back();
    const open = await curatorItem("Open Knowledge curator");
    await act(async () => open.click());
    expect(view.router.state.location.pathname).toBe(`${base}/installed`);

    known.listAgents = async () => {
      throw new Error("offline");
    };
    await view.back();
    const unavailable = await curatorItem("Knowledge curator unavailable");
    expect(unavailable.getAttribute("aria-disabled")).toBe("true");
  } finally {
    await view.unmount();
    permissions.pop();
    delete known.listAgents;
  }
});

test("Knowledge: an entry's Back and ← Knowledge return to the Library's search", async () => {
  const view = await mountListRoutes(routes, statePath);
  try {
    await waitFor(() => view.text().includes("Invoices go out"));
    await view.type("deploy");
    await waitFor(() => !view.text().includes("Invoices go out"));
    expect(view.search().get("q")).toBe("deploy");
    expect(view.text()).toContain("Deploys need a second reviewer");

    // Open the entry from the results (same route, new address), then Back.
    await view.leave(`${statePath}?entry=${entries[0]!.id}`);
    expect(view.searchbox()).toBeNull();
    await view.back();
    await waitFor(() => view.text().includes("Deploys need"));
    expect(view.searchbox()?.value).toBe("deploy");
    expect(view.text()).not.toContain("Invoices go out");

    // Open it again, then the page's own back link.
    await view.leave(`${statePath}?entry=${entries[0]!.id}`);
    const back = [...view.container.querySelectorAll<HTMLElement>("button, a")].find(
      (each) => each.textContent?.trim() === "Knowledge",
    );
    if (!back) throw new Error("Missing the entry's back link");
    await act(async () => back.click());
    await waitFor(() => view.searchbox() !== null);
    expect(view.search().get("q")).toBe("deploy");
    expect(view.searchbox()?.value).toBe("deploy");

    // Leave Knowledge altogether, then Back.
    await view.leave();
    await view.back();
    await waitFor(() => view.text().includes("Deploys need"));
    expect(view.searchbox()?.value).toBe("deploy");
    expect(view.text()).not.toContain("Invoices go out");
  } finally {
    await view.unmount();
  }
});

test("External knowledge loads on open and settles an unverified account without a spinner", async () => {
  const listCapabilities = mock(async (_workspace: string) => ({
    items: [
      {
        id: "notion",
        kind: "mcp",
        name: "Notion",
        enabled: true,
        metadata: {},
        providerDomain: "notion.com",
        mcpUrl: "https://mcp.notion.com/mcp",
        connectionRef: { kind: "oauth2", providerDomain: "notion.com", connectionId: "account" },
      },
    ],
  }));
  const inventory = mock(async () => {
    throw new Error("Inventory unavailable");
  });
  const reads = {
    listCapabilities,
    listOwnConnectionAccounts: inventory,
    listConnections: async () => [],
    connectTransport: () => ({ catalog: async () => [] }),
    catalogAssetUrl: () => null,
  };
  const permissions = context.accessContext.workspaceGrants[0]!.permissions;
  permissions.push("connections:read");
  Object.assign(known, reads);
  const view = await mountListRoutes(routes, statePath);
  try {
    expect(listCapabilities).not.toHaveBeenCalled();
    await view.leave(statePath + "?view=external");
    await waitFor(() => view.text().includes("Notion"));
    expect(listCapabilities).toHaveBeenCalledWith(workspaceId);
    expect(inventory).toHaveBeenCalled();
    expect(view.text()).toContain("Notion");
    expect(view.text()).toContain("Status unavailable");
    expect(view.text()).not.toContain("Loading sources");
    expect(listCapabilities).toHaveBeenCalledTimes(1);
  } finally {
    await view.unmount();
    permissions.pop();
    for (const key of Object.keys(reads)) delete known[key];
  }
});
