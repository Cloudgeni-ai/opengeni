// Run explicitly through session-capability-card.test.tsx so Radix sees the DOM at import time.
import { t } from "../../lib/console-text";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, StrictMode } from "react";
import { readFileSync } from "node:fs";
import { configureContentHosting } from "../../../lib/content-hosting";

import { CapabilityCatalogItem } from "@opengeni/contracts";
import type { AuthNeededItem } from "../../../timeline";
import type { ChatSession as Session, UpdateSessionToolPolicyRequest } from "@opengeni/sdk";

const catalogItem = CapabilityCatalogItem.parse({
  id: "example",
  kind: "mcp",
  source: "manual",
  name: "Example",
  providerDomain: "api.example.com",
  mcpUrl: "https://api.example.com/mcp",
  authKind: "api_key",
  runtime: { available: true, mcpServerId: "example" },
  tools: [{ kind: "mcp", id: "example" }],
});
let personal = false;
let liveCatalogItem = catalogItem;
let enabled = false;
let createdCatalogItem: CapabilityCatalogItem | null = null;
let connections: unknown[] = [];
const row = {
  id: "connection",
  providerDomain: "api.example.com",
  kind: "api_key",
  subjectId: null,
  status: "active",
};
const createConnection = mock(async () => {
  connections.push(row);
  return row;
});
const updateConnection = mock(async () => row);
const enableCapability = mock(async () => {
  enabled = true;
});
const getGitHubApp = mock(async () => ({
  status: "unbound",
  configured: true,
  linkUrl: "https://api.example.test/github/connect",
}));
const refreshGitHub = mock(async () => {});
let sessionAccess: Map<string, Session> | null = null;
const updateSessionToolPolicy = mock(
  async (_workspaceId: string, _id: string, request: UpdateSessionToolPolicyRequest) =>
    ({
      firstPartyMcpTools: request.mode === "explicit" ? request.firstPartyMcpTools : [],
    }) as Session,
);
const continueAfterCapabilitySetup = mock(
  async (_workspaceId: string, _sessionId: string, _request: { capabilityId: string }) => ({
    outcome: "queued" as const,
    updateId: "update",
  }),
);
const context = {
  client: {
    continueAfterCapabilitySetup,
    connectTransport: () => ({}),
    listCapabilities: async () => ({
      items: [
        {
          ...liveCatalogItem,
          enabled,
          ...(personal
            ? {
                connectionRef: {
                  subjectScope: "subject",
                  providerDomain: "api.example.com",
                  kind: "api_key",
                },
              }
            : {}),
        },
        ...(createdCatalogItem ? [createdCatalogItem] : []),
      ],
    }),
    createCapability: mock(
      async (
        _workspaceId: string,
        input: { name: string; endpointUrl?: string; connectInputs?: Record<string, string> },
      ) => {
        createdCatalogItem = CapabilityCatalogItem.parse({
          id: "mcp:reviewed",
          kind: "mcp",
          source: "manual",
          name: input.name,
          endpointUrl: input.endpointUrl ?? "https://contoso.crm4.dynamics.com/api/mcp",
          runtime: { available: true, mcpServerId: "reviewed" },
        });
        return createdCatalogItem;
      },
    ),
    inspectMcpAuthentication: mock(
      async (): Promise<{
        kind: "oauth2" | "none" | "unknown";
        message?: string | undefined;
      }> => ({ kind: "none" }),
    ),
    listConnections: async () => connections,
    listOwnConnectionAccounts: async () => connections,
    listSocialConnections: async () => [],
    listSlackInstallationBindings: async () => [],
    listIntegrationDefinitions: async () => ({ definitions: [] }),
    listApiIntegrations: async () => ({ integrations: [] }),
    catalogAssetUrl: (path: string) => path,
    getGitHubApp,
    createConnection,
    updateConnection,
    enableCapability,
    updateSessionToolPolicy,
    getSession: async (_workspaceId: string, id: string): Promise<Session> =>
      sessionAccess?.get(id) ??
      ({
        id: "session",
        workspaceId: "workspace",
        tenancy: { visibility: "workspace", authorityEpoch: 4 },
        tools: [{ kind: "mcp", id: "example" }],
        toolPolicy: { mode: "explicit" },
        firstPartyMcpTools: [],
        toolPolicyVersion: 1,
      } as unknown as Session),
  },
  workspaceCapabilityCatalog: [catalogItem],
  githubStatus: null as { status: string } | null,
  githubRepos: [],
  githubCatalogReady: true,
  githubStatusFailed: false,
  repoBusy: false,
  personalGitHubBusy: false,
  refreshGitHub,
  refreshPersonalGitHub: async () => {},
  captureWorkspaceInvocation: () => ({ revision: 1 }),
  workspaces: [],
  refreshWorkspaceMcpServers: async () => {},
  accessContext: {
    subjectId: "human",
    workspaceGrants: [{ workspaceId: "workspace", permissions: ["connections:read"] }],
  },
};
mock.module("../../app-context", () => ({ useAppContext: () => context }));
mock.module("sonner", () => ({ toast: { success: () => {}, error: () => {} } }));
GlobalRegistrator.register();
const { sessionAuthRecommendation } = await import("../../../session-auth-recommendation");
const { buildTimeline } = await import("../../..");
const { createRoot } = await import("react-dom/client");
const { SessionCapabilityCard } = await import("./session-capability-card");
const item = {
  id: "notice",
  kind: "auth-needed",
  serverId: "opengeni",
  providerDomain: "api.example.com",
  reason: "missing_connection",
  capability: {
    id: "example",
    name: "Example",
    kind: "mcp",
    action: "add_credentials",
    rationale: "Use Example for your report.",
    requiredVariables: [],
  },
} as unknown as AuthNeededItem;
beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined }).IS_REACT_ACT_ENVIRONMENT =
    true;
});
afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});
async function render(
  personalAccount = false,
  currentCatalogItem = catalogItem,
  cachedCatalogItem = catalogItem,
  missingGrant = false,
  visibility: "private" | "workspace" = "workspace",
  noticeOverride: AuthNeededItem = item,
) {
  sessionAccess = null;
  updateSessionToolPolicy.mockClear();
  continueAfterCapabilitySetup.mockClear();
  context.accessContext.subjectId = "human";
  personal = personalAccount;
  liveCatalogItem = currentCatalogItem;
  context.workspaceCapabilityCatalog = [cachedCatalogItem];
  enabled = personalAccount;
  connections = personalAccount ? [{ ...row, subjectId: "owner", authorityId: "authority" }] : [];
  updateConnection.mockClear();
  createConnection.mockClear();
  enableCapability.mockClear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  let notice = noticeOverride;
  if (missingGrant) {
    const startupEvents = [
      {
        id: "startup-auth",
        workspaceId: "workspace",
        sessionId: "session",
        turnId: "turn",
        turnAttemptId: "attempt",
        sequence: 1,
        type: "tool.auth_needed",
        occurredAt: "2026-09-11T00:00:00.000Z",
        payload: {
          serverId: "example",
          providerDomain: "api.example.com",
          reason: "personal_authority_unavailable",
        },
      },
    ];
    expect(buildTimeline(t, startupEvents)).toEqual([]);
    const requested = buildTimeline(t, [
      ...startupEvents,
      {
        ...startupEvents[0]!,
        id: "requested-auth",
        sequence: 2,
        payload: {
          serverId: "example",
          toolName: "capability_authorization_request",
          providerDomain: "api.example.com",
          reason: "missing_connection",
          capability: {
            id: "example",
            name: "Example",
            kind: "mcp",
            source: "manual",
            action: "connect",
            rationale: "Review permission to use your personal account for this request.",
            requiredVariables: [],
          },
        },
      },
    ]);
    const auth = requested.find((entry) => entry.kind === "auth-needed");
    expect(auth).toBeDefined();
    if (!auth) throw new Error("Requested authorization event was lost from the timeline");
    const recommendation = sessionAuthRecommendation(
      t,
      auth,
      (await context.client.listCapabilities()).items as CapabilityCatalogItem[],
    );
    expect(recommendation).toBeDefined();
    if (!recommendation) throw new Error("Requested authorization did not resolve to consent");
    notice = recommendation;
  }
  await act(async () =>
    root.render(
      <StrictMode>
        <SessionCapabilityCard
          item={notice}
          workspaceId="workspace"
          sessionId="session"
          visibility={visibility}
        />
      </StrictMode>,
    ),
  );
  return {
    container: document.body,
    host: container,
    rerender: async (workspaceId: string) => {
      await act(async () =>
        root.render(
          <StrictMode>
            <SessionCapabilityCard item={notice} workspaceId={workspaceId} sessionId="session" />
          </StrictMode>,
        ),
      );
    },
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
function button(container: HTMLElement, label: string) {
  const result = [...container.querySelectorAll("button")].find((node) =>
    actionName(node).includes(label),
  );
  if (!result) throw new Error(`Missing ${label}: ${container.textContent}`);
  return result;
}
/** A card's action by its accessible name: the button shows only the verb. */
function actionName(node: Element) {
  return node.getAttribute("aria-label") ?? node.textContent ?? "";
}
function hasAction(container: HTMLElement, label: string) {
  return [...container.querySelectorAll("button")].some((node) => actionName(node).includes(label));
}
/** A finished card says one status, "Connected", with its check on that line. */
function expectConnected(container: HTMLElement) {
  const card = container.querySelector('[data-state="complete"]');
  expect(card).not.toBeNull();
  const status = card!.querySelector('[role="status"]');
  expect(status?.textContent).toBe("Connected");
  expect(status?.querySelector("svg")).not.toBeNull();
  // The header is the logo and the name: no check or kind pill beside them.
  const header = card!.querySelector(".og-session-capability-header");
  expect(header?.querySelector("svg")).toBeNull();
  expect(header?.querySelector(".og-session-capability-type")).toBeNull();
  expect(card!.textContent).not.toContain("Available in this conversation");
}

describe("conversation connection card", () => {
  // The committed catalog overlay names a registry row; the card must show that
  // name, its vendored mark and "Connect <name>", never the raw provider domain.
  const searchConsoleIdentity = (
    JSON.parse(
      readFileSync(new URL("../../../../../../data/catalog/curated.json", import.meta.url), "utf8"),
    ) as { identities?: Array<{ mcpUrl: string; name?: string }> }
  ).identities?.find((entry) => entry.mcpUrl === "https://searchconsole.googleapis.com/mcp");
  const registryRow = (name: string, logoAssetPath: string | null) =>
    CapabilityCatalogItem.parse({
      id: "mcp:integrations-sh:searchconsole-googleapis-com-3e3dfe26964c",
      kind: "mcp",
      source: "registry",
      name,
      providerDomain: "searchconsole.googleapis.com",
      mcpUrl: "https://searchconsole.googleapis.com/mcp",
      authKind: "none",
      logoAssetPath,
      metadata: {
        logoSource: logoAssetPath ? "vendored" : "generic_monogram",
        originalLogoUrl: null,
      },
    });
  const registryNotice = (name: string) =>
    ({
      ...item,
      providerDomain: "searchconsole.googleapis.com",
      capability: {
        ...item.capability!,
        id: "mcp:integrations-sh:searchconsole-googleapis-com-3e3dfe26964c",
        name,
        action: "connect",
        rationale: "Enable the available Search Console integration.",
      },
    }) as AuthNeededItem;

  test("a registry row shows the service's reviewed name, its mark and Connect <name>", async () => {
    expect(searchConsoleIdentity?.name).toBe("Google Search Console");
    const name = searchConsoleIdentity!.name!;
    const logoPath = "catalog-assets/searchconsole.googleapis.com/3e3dfe26964c.svg";
    const catalogRow = registryRow(name, logoPath);
    // Served through the API's catalog-asset route; a data URL keeps the test DOM from fetching.
    const assetUrl = context.client.catalogAssetUrl;
    const served =
      "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";
    context.client.catalogAssetUrl = (path: string) => (path === logoPath ? served : path);
    // The agent's request may still carry the raw domain; the live catalog wins.
    const h = await render(
      false,
      catalogRow,
      catalogRow,
      false,
      "workspace",
      registryNotice("searchconsole.googleapis.com"),
    );
    try {
      const card = h.host.querySelector(".og-session-capability-identity");
      expect(card?.querySelector("h3")?.textContent).toBe("Google Search Console");
      expect(card?.querySelector("span")?.textContent).toBe(
        "MCP server · searchconsole.googleapis.com",
      );
      expect(h.host.querySelector(".og-session-capability-logo img")?.getAttribute("src")).toBe(
        served,
      );
      expect(button(h.host, "Connect Google Search Console")).toBeDefined();
      expect(hasAction(h.host, "Connect searchconsole.googleapis.com")).toBe(false);
    } finally {
      context.client.catalogAssetUrl = assetUrl;
      await h.close();
    }
  });

  // Site icons load only through the page's image proxy, as the web app
  // configures it. A data URL proxy keeps the test DOM from fetching.
  const proxy = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
  const proxied = (url: string) => `${proxy}?url=${encodeURIComponent(url)}`;
  const withImageProxy = async (run: () => Promise<void>) => {
    configureContentHosting({ imageProxy: { url: proxy, directOrigins: [] } });
    try {
      await run();
    } finally {
      configureContentHosting({});
    }
  };

  test("a row still titled by its domain says it once and shows its site icon before a monogram", () =>
    withImageProxy(async () => {
      const catalogRow = registryRow("searchconsole.googleapis.com", null);
      const h = await render(
        false,
        catalogRow,
        catalogRow,
        false,
        "workspace",
        registryNotice(catalogRow.name),
      );
      try {
        const card = h.host.querySelector(".og-session-capability-identity");
        expect(card?.querySelector("h3")?.textContent).toBe("searchconsole.googleapis.com");
        // The domain is the name, so the line under it carries only the kind.
        expect(card?.querySelector("span")?.textContent).toBe("MCP server");
        // No catalog logo: the service's own site icon, then the monogram if it fails.
        const image = h.host.querySelector(".og-session-capability-logo img");
        expect(image?.getAttribute("src")).toBe(
          proxied("https://searchconsole.googleapis.com/favicon.ico"),
        );
        expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
        await act(async () => image!.dispatchEvent(new Event("error")));
        expect(h.host.querySelector(".og-session-capability-logo img")).toBeNull();
        expect(h.host.querySelector(".og-session-capability-logo")?.textContent).toBe("SE");
      } finally {
        await h.close();
      }
    }));

  test("a server someone added by hand shows its service's logo, not its initials", () =>
    withImageProxy(async () => {
      // As ElevenLabs' hosted MCP is added: no catalog logo and no provider domain,
      // only its server address; the chat request names just the API host.
      const added = CapabilityCatalogItem.parse({
        id: "mcp:elevenlabs-1a1lcxl",
        kind: "mcp",
        source: "manual",
        name: "ElevenLabs",
        endpointUrl: "https://api.elevenlabs.io/mcp",
        authKind: "api_key",
        runtime: { available: true, mcpServerId: "elevenlabs" },
      });
      const h = await render(false, added, added, false, "workspace", {
        ...item,
        providerDomain: "api.elevenlabs.io",
        capability: { ...item.capability!, id: added.id, name: "ElevenLabs" },
      } as AuthNeededItem);
      try {
        const mark = h.host.querySelector(".og-session-capability-logo");
        expect(mark?.getAttribute("data-mark")).toBe("image");
        expect(mark?.querySelector("img")?.getAttribute("src")).toBe(
          proxied("https://elevenlabs.io/favicon.ico"),
        );
        expect(mark?.textContent).not.toBe("EL");
        // Its kind shares the quiet line under the name, never a pill in the corner.
        const identity = h.host.querySelector(".og-session-capability-identity");
        expect(identity?.querySelector("span")?.textContent).toBe("MCP server");
        expect(h.host.querySelector(".og-session-capability-type")).toBeNull();
        // The note says what happens next; the card already says you choose access.
        expect(h.host.textContent).toContain("You choose what to authorize");
        expect(h.host.textContent).not.toContain("Review access before signing in");
      } finally {
        await h.close();
      }
    }));

  test("1Password setup preserves the chat and links to this workspace's protected form", async () => {
    const onePassword = CapabilityCatalogItem.parse({
      id: "api:1password",
      name: "1Password",
      kind: "api",
      source: "built_in",
      surfaceType: "first_party_onepassword",
      providerDomain: "1password.com",
      runtime: { available: true },
    });
    const notice = {
      ...item,
      capability: {
        ...item.capability!,
        id: onePassword.id,
        name: "1Password",
        kind: "api" as const,
      },
    };
    const h = await render(false, onePassword, onePassword, false, "workspace", notice);
    try {
      await act(async () => button(h.container, "Connect").click());
      const link = h.container.querySelector<HTMLAnchorElement>('a[href*="/secrets"]');
      expect(link?.getAttribute("href")).toBe(
        "/workspaces/workspace/secrets?view=connect-1password",
      );
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(createConnection).not.toHaveBeenCalled();
      expect(enableCapability).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  const fiken = CapabilityCatalogItem.parse({
    id: "api:fiken",
    name: "Fiken",
    kind: "api",
    source: "built_in",
    surfaceType: "first_party_fiken",
    providerDomain: "fiken.no",
    enabled: true,
    tools: [{ kind: "mcp", id: "opengeni" }],
    metadata: { firstPartyMcpTools: ["fiken_companies_list", "fiken_invoices_list"] },
  });
  async function renderFiken() {
    const notice = {
      ...item,
      capability: { ...item.capability!, id: fiken.id, name: "Fiken", kind: "api" as const },
    };
    const h = await render(false, fiken, fiken, false, "workspace", notice);
    enabled = true;
    connections = [
      { ...row, providerDomain: "fiken.no", metadata: { credentialRole: "fiken_api_token" } },
    ];
    sessionAccess = new Map(
      ["parent", "session"].map((id) => [
        id,
        {
          id,
          title: id === "parent" ? "Accounting parent" : "Accounting child",
          parentSessionId: id === "parent" ? null : "parent",
          tools: [{ kind: "mcp", id: "existing" }],
          firstPartyMcpTools: ["session_pause"],
          toolPolicyVersion: 3,
          toolPolicy: {
            mode: "explicit",
            inheritedFromSessionId: id === "parent" ? null : "parent",
          },
          effectiveToolPolicy: { mandatoryIds: ["opengeni"] },
        } as Session,
      ]),
    );
    await act(async () => button(h.container, "Review").click());
    return h;
  }
  test("child Fiken review makes no writes until explicit parent confirmation", async () => {
    const h = await renderFiken();
    try {
      await act(async () => button(h.container, "Add tools").click());
      expect(h.container.textContent).toContain("This chat inherits its tool access");
      expect(h.container.textContent).toContain("Accounting parent");
      expect(
        h.container.querySelector('a[href="/workspaces/workspace/sessions/parent"]'),
      ).not.toBeNull();
      expect(h.container.textContent).not.toContain("Ask an admin");
      expect(updateSessionToolPolicy).not.toHaveBeenCalled();
      await act(async () => button(h.container, "Enable in parents and add tools").click());
      expect(updateSessionToolPolicy.mock.calls.map((call) => call[1])).toEqual([
        "parent",
        "session",
      ]);
      // The agent continues its request only after the reviewed access applied.
      expect(continueAfterCapabilitySetup.mock.calls).toEqual([
        ["workspace", "session", { capabilityId: "api:fiken" }],
      ]);
      expect(createConnection).not.toHaveBeenCalled();
      expect(updateConnection).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  test("canceling parent review makes no policy changes", async () => {
    const h = await renderFiken();
    try {
      await act(async () => button(h.container, "Add tools").click());
      await act(async () => button(h.container, "Cancel").click());
      expect(updateSessionToolPolicy).not.toHaveBeenCalled();
      expect(continueAfterCapabilitySetup).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  test("stale parent review stays incomplete and requires another review", async () => {
    const h = await renderFiken();
    try {
      await act(async () => button(h.container, "Add tools").click());
      sessionAccess!.get("parent")!.toolPolicyVersion++;
      await act(async () => button(h.container, "Enable in parents and add tools").click());
      expect(h.container.textContent).toContain("Chat access changed");
      expect(button(h.container, "Add tools")).toBeDefined();
      expect(updateSessionToolPolicy).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  test("changing the human actor invalidates a pending parent approval", async () => {
    const h = await renderFiken();
    try {
      await act(async () => button(h.container, "Add tools").click());
      context.accessContext.subjectId = "other-human";
      await h.rerender("workspace");
      expect(h.container.textContent).not.toContain("Enable in parents and add tools");
      expect(updateSessionToolPolicy).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  test("retired in-flight preparation cannot block the new actor or clear its work", async () => {
    const h = await renderFiken();
    const original = context.client.getSession;
    let completeRead!: (session: Session) => void;
    context.client.getSession = async () =>
      await new Promise<Session>((resolve) => {
        completeRead = resolve;
      });
    try {
      await act(async () => button(h.container, "Add tools").click());
      expect(button(h.container, "Add tools").disabled).toBe(true);
      context.accessContext.subjectId = "other-human";
      context.client.getSession = original;
      await h.rerender("workspace");
      expect(button(h.container, "Add tools").disabled).toBe(false);
      await act(async () => button(h.container, "Add tools").click());
      expect(h.container.textContent).toContain("Enable in parents and add tools");
      await act(async () => completeRead(sessionAccess!.get("session")!));
      expect(h.container.textContent).toContain("Enable in parents and add tools");
      expect(updateSessionToolPolicy).not.toHaveBeenCalled();
    } finally {
      context.client.getSession = original;
      await h.close();
    }
  });

  test("URL-less setup keeps provider guidance without offering an ineffective retry", async () => {
    context.client.inspectMcpAuthentication.mockClear();
    const custom = CapabilityCatalogItem.parse({
      ...catalogItem,
      authKind: null,
      mcpUrl: null,
      endpointUrl: null,
      metadata: {},
    });
    const h = await render(false, custom, custom);
    try {
      await act(async () => button(h.container, "Connect Example").click());
      expect(h.container.textContent).toContain("Check the provider's instructions.");
      expect(
        [...h.container.querySelectorAll("button")].some((node) => node.textContent === "Retry"),
      ).toBe(false);
      expect(context.client.inspectMcpAuthentication).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  test("shows discovery failures and retries into OAuth without writing a connection", async () => {
    let inspections = 0;
    context.client.inspectMcpAuthentication.mockImplementation(async () => {
      inspections += 1;
      return inspections === 1
        ? {
            kind: "unknown",
            message: "The provider returned HTTP 403 while checking how to sign in.",
          }
        : { kind: "oauth2" };
    });
    const custom = { ...catalogItem, authKind: null, metadata: { authDiscovery: "unknown" } };
    const h = await render(false, custom, custom);
    try {
      await act(async () => button(h.container, "Connect Example").click());
      expect(h.container.textContent).toContain("HTTP 403");
      await act(async () => button(h.container, "Retry").click());
      expect(inspections).toBe(2);
      expect(h.container.textContent).not.toContain("HTTP 403");
      expect(button(h.container, "Connect for workspace").disabled).toBe(false);
      expect(createConnection).not.toHaveBeenCalled();
      expect(enableCapability).not.toHaveBeenCalled();
    } finally {
      context.client.inspectMcpAuthentication.mockImplementation(async () => ({ kind: "none" }));
      await h.close();
    }
  });

  test("reviews an agent-suggested URL before a human adds the MCP catalog entry", async () => {
    createdCatalogItem = null;
    context.client.createCapability.mockClear();
    const suggested = {
      ...item,
      id: "custom-mcp-notice",
      capability: null,
      providerDomain: "mcp.example.test",
      setupRequest: {
        kind: "mcp" as const,
        name: "Internal Tools",
        endpointUrl: "https://mcp.example.test/mcp",
        rationale: "Find the records you asked about.",
      },
    } as AuthNeededItem;
    const h = await render(false, catalogItem, catalogItem, false, "workspace", suggested);
    try {
      expect(h.host.textContent).toContain("Find the records you asked about.");
      expect(context.client.createCapability).not.toHaveBeenCalled();
      await act(async () => {
        button(h.host, "Review server").click();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(h.host.querySelector('[data-state="setup"]')).not.toBeNull();
      expect(h.container.textContent).toContain("Server URL");
      expect(button(h.container, "Add MCP server").disabled).toBe(true);
      expect(h.container.textContent).toContain(
        "Someone who can add connections here needs to add this server",
      );
      // A member (connections:write) adds it; no admin permission is needed.
      context.accessContext.workspaceGrants = [
        { workspaceId: "workspace", permissions: ["connections:write", "connections:read"] },
      ];
      await h.rerender("workspace");
      expect(button(h.container, "Add MCP server").disabled).toBe(false);
      await act(async () => button(h.container, "Add MCP server").click());
      expect(context.client.createCapability).toHaveBeenCalledTimes(1);
      expect(context.client.createCapability).toHaveBeenCalledWith("workspace", {
        kind: "mcp",
        source: "manual",
        name: "Internal Tools",
        endpointUrl: "https://mcp.example.test/mcp",
      });
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
      await act(async () => new Promise((resolve) => setTimeout(resolve, 40)));
      expect(document.activeElement).toBe(button(h.container, "Connect Internal Tools"));
      await act(async () => button(h.container, "Connect Internal Tools").click());
      expect(h.container.textContent).toContain("Add to workspace");
    } finally {
      context.accessContext.workspaceGrants = [
        { workspaceId: "workspace", permissions: ["connections:read"] },
      ];
      createdCatalogItem = null;
      await h.close();
    }
  });

  test("a card with connect-time inputs asks for them in one field and adds that connection", async () => {
    createdCatalogItem = null;
    context.client.createCapability.mockClear();
    const inputsNotice = (value?: string) =>
      ({
        ...item,
        id: `inputs-notice-${value ?? "empty"}`,
        providerDomain: "dynamics.com",
        capability: {
          id: "api:microsoft-dynamics",
          name: "Microsoft Dynamics",
          kind: "api",
          source: "built_in",
          action: "connect",
          rationale: "Connect Microsoft Dynamics so the agent can use it for this task.",
          requiredVariables: [],
          inputs: [
            {
              id: "endpointUrl",
              label: "Environment address",
              placeholder: "https://contoso.crm4.dynamics.com",
              ...(value ? { value } : {}),
            },
          ],
        },
      }) as AuthNeededItem;
    // Without permission to add connections: say who can, and ask for nothing.
    const viewer = await render(
      false,
      catalogItem,
      catalogItem,
      false,
      "workspace",
      inputsNotice("contoso.crm4.dynamics.com"),
    );
    try {
      expect(viewer.host.textContent).toContain("Ask a workspace admin to add Microsoft Dynamics");
      expect(viewer.host.querySelector("input")).toBeNull();
    } finally {
      await viewer.close();
    }
    context.accessContext.workspaceGrants = [
      { workspaceId: "workspace", permissions: ["connections:write", "connections:read"] },
    ];
    const empty = await render(false, catalogItem, catalogItem, false, "workspace", inputsNotice());
    try {
      // One field and one action, which waits for a value.
      expect(empty.host.querySelectorAll("input")).toHaveLength(1);
      expect(empty.host.querySelector("input")!.placeholder).toBe(
        "https://contoso.crm4.dynamics.com",
      );
      expect(empty.host.querySelectorAll("button")).toHaveLength(1);
      expect(button(empty.host, "Connect").disabled).toBe(true);
    } finally {
      await empty.close();
    }
    const h = await render(
      false,
      catalogItem,
      catalogItem,
      false,
      "workspace",
      inputsNotice("contoso.crm4.dynamics.com/main.aspx"),
    );
    try {
      expect(h.host.textContent).toContain("Environment address");
      expect(h.host.querySelector("input")!.value).toBe("contoso.crm4.dynamics.com/main.aspx");
      // A refusal is shown on the card, and nothing else changes.
      context.client.createCapability.mockImplementationOnce(async () => {
        throw new Error("That isn't a Dynamics environment address.");
      });
      await act(async () => button(h.host, "Connect").click());
      expect(h.host.querySelector('[role="alert"]')).not.toBeNull();
      expect(h.host.querySelector("input")).not.toBeNull();
      await act(async () => button(h.host, "Connect").click());
      expect(context.client.createCapability).toHaveBeenLastCalledWith("workspace", {
        kind: "mcp",
        source: "manual",
        name: "Microsoft Dynamics",
        connectFor: "api:microsoft-dynamics",
        connectInputs: { endpointUrl: "contoso.crm4.dynamics.com/main.aspx" },
      });
      // The added environment's own card follows.
      expect(hasAction(h.host, "Connect Microsoft Dynamics")).toBe(true);
      expect(h.host.querySelector("input")).toBeNull();
    } finally {
      context.accessContext.workspaceGrants = [
        { workspaceId: "workspace", permissions: ["connections:read"] },
      ];
      createdCatalogItem = null;
      await h.close();
    }
  });

  test("a viewer returning after an admin adds the proposed server sees the connection action", async () => {
    createdCatalogItem = CapabilityCatalogItem.parse({
      id: "mcp:reviewed",
      kind: "mcp",
      source: "manual",
      name: "Internal Tools",
      endpointUrl: "https://mcp.example.test/mcp",
      runtime: { available: true, mcpServerId: "reviewed" },
    });
    context.accessContext.workspaceGrants = [
      { workspaceId: "workspace", permissions: ["connections:read"] },
    ];
    context.client.createCapability.mockClear();
    const suggested = {
      ...item,
      id: "custom-mcp-notice-return",
      capability: null,
      providerDomain: "mcp.example.test",
      setupRequest: {
        kind: "mcp" as const,
        name: "Internal Tools",
        endpointUrl: "https://mcp.example.test/mcp",
        rationale: "Find the requested records.",
      },
    } as AuthNeededItem;
    const h = await render(false, catalogItem, catalogItem, false, "workspace", suggested);
    try {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
      expect(h.host.textContent).not.toContain("needs to add this server");
      expect(context.client.createCapability).not.toHaveBeenCalled();
    } finally {
      createdCatalogItem = null;
      await h.close();
    }
  });

  // Opening a chat whose requested server is added already must never draw
  // the add-server step ("Review server") before the card turns Connected.
  const addedServer = CapabilityCatalogItem.parse({
    id: "mcp:reviewed",
    kind: "mcp",
    source: "manual",
    name: "Internal Tools",
    endpointUrl: "https://mcp.example.test/mcp",
    runtime: { available: true, mcpServerId: "reviewed" },
  });
  const requestedServer = {
    ...item,
    id: "custom-mcp-notice-added",
    capability: null,
    providerDomain: "mcp.example.test",
    setupRequest: {
      kind: "mcp" as const,
      name: "Internal Tools",
      endpointUrl: "https://mcp.example.test/mcp",
      rationale: "Find the requested records.",
    },
  } as AuthNeededItem;
  /** Every text the card showed while it rendered, including its first paint. */
  async function textsWhileRendering(
    catalog: { ready: boolean; loaded: boolean },
    cached: CapabilityCatalogItem,
  ) {
    const texts: string[] = [];
    context.client.createCapability.mockClear();
    const observer = new MutationObserver(() => texts.push(document.body.textContent ?? ""));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    Object.assign(context, {
      workspaceMcpCatalogReady: catalog.ready,
      workspaceMcpCatalogLoadedSuccessfully: catalog.loaded,
    });
    const h = await render(false, catalogItem, cached, false, "workspace", requestedServer);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    observer.disconnect();
    texts.push(h.host.textContent ?? "");
    return { h, texts };
  }
  const resetCatalogFlags = () =>
    Object.assign(context, {
      workspaceMcpCatalogReady: undefined,
      workspaceMcpCatalogLoadedSuccessfully: undefined,
    });

  test("a requested server already added is its connection card from the first paint", async () => {
    createdCatalogItem = addedServer;
    const { h, texts } = await textsWhileRendering({ ready: true, loaded: true }, addedServer);
    try {
      expect(texts.some((text) => text.includes("Review server"))).toBe(false);
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
      expect(context.client.createCapability).not.toHaveBeenCalled();
    } finally {
      createdCatalogItem = null;
      resetCatalogFlags();
      await h.close();
    }
  });

  test("a requested server waits quietly while the chat's catalog loads", async () => {
    createdCatalogItem = addedServer;
    const { h, texts } = await textsWhileRendering({ ready: false, loaded: false }, catalogItem);
    try {
      expect(texts.some((text) => text.includes("Review server"))).toBe(false);
      expect(h.host.textContent).toContain(t("sessionMcpCapabilityCard.checkingConnection"));
      expect(h.host.querySelectorAll("button")).toHaveLength(0);
    } finally {
      createdCatalogItem = null;
      resetCatalogFlags();
      await h.close();
    }
  });

  test("when the chat's catalog failed, the card checks on its own before offering Review server", async () => {
    createdCatalogItem = addedServer;
    const refresh = mock(async () => {});
    const previousRefresh = context.refreshWorkspaceMcpServers;
    context.refreshWorkspaceMcpServers = refresh;
    const { h, texts } = await textsWhileRendering({ ready: true, loaded: false }, catalogItem);
    try {
      // Its own read finds the server: straight to the connection card.
      expect(texts.some((text) => text.includes("Review server"))).toBe(false);
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
      // The chat's catalog predates the server: it is read again first, so
      // the card that follows is the server's own card with its real state.
      expect(refresh).toHaveBeenCalledWith("workspace");
    } finally {
      context.refreshWorkspaceMcpServers = previousRefresh;
      createdCatalogItem = null;
      resetCatalogFlags();
      await h.close();
    }
  });

  test("a requested server already added stays its connection card while the catalog reloads", async () => {
    createdCatalogItem = addedServer;
    const { h } = await textsWhileRendering({ ready: true, loaded: true }, addedServer);
    try {
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
      // Another card refreshes the chat's catalog: nothing goes back to checking.
      const texts: string[] = [];
      const observer = new MutationObserver(() => texts.push(h.host.textContent ?? ""));
      observer.observe(h.host, { childList: true, subtree: true, characterData: true });
      Object.assign(context, { workspaceMcpCatalogLoadedSuccessfully: false });
      await h.rerender("workspace");
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      observer.disconnect();
      expect(
        texts.some(
          (text) =>
            text.includes("Review server") ||
            text.includes(t("sessionMcpCapabilityCard.checkingConnection")),
        ),
      ).toBe(false);
      expect(hasAction(h.host, "Connect Internal Tools")).toBe(true);
    } finally {
      createdCatalogItem = null;
      resetCatalogFlags();
      await h.close();
    }
  });
  const githubItem = {
    ...catalogItem,
    id: "api:github-app",
    kind: "api" as const,
    name: "GitHub App",
    providerDomain: "github.com",
  };
  const allowGitHub = () => {
    context.accessContext.workspaceGrants = [
      {
        workspaceId: "workspace",
        permissions: ["connections:read", "github:use", "sessions:control"],
      },
    ];
  };
  const githubNotice = {
    ...item,
    capability: {
      ...item.capability!,
      id: "api:github-app",
      kind: "api" as const,
      name: "GitHub App",
    },
  } as AuthNeededItem;

  test("GitHub's bundled logo and verified binding persist in the conversation card", async () => {
    allowGitHub();
    context.githubStatus = { status: "bound" };
    const h = await render(false, githubItem, githubItem, false, "workspace", githubNotice);
    try {
      // Happy DOM cannot serve static assets; the source path is checked in
      // capability-logo-source.test.ts, while this verifies the live card state.
      expect(h.container.querySelector('[data-state="complete"]')).not.toBeNull();
      expect(h.container.textContent).toContain("Connected to this workspace");
      expect(h.container.textContent).not.toContain("Available in this conversation");
      expect(hasAction(h.container, "Connect GitHub App")).toBe(false);
    } finally {
      await h.close();
      context.githubStatus = null;
    }
  });

  test("a returning GitHub binding refreshes the existing card, including later disconnection", async () => {
    allowGitHub();
    context.githubStatus = { status: "unbound" };
    const h = await render(false, githubItem, githubItem, false, "workspace", githubNotice);
    try {
      expect(h.container.querySelector('[data-state="suggested"]')).not.toBeNull();
      context.githubStatus = { status: "bound" };
      await h.rerender("workspace");
      expect(h.container.querySelector('[data-state="complete"]')).not.toBeNull();
      context.githubStatus = { status: "unbound" };
      await h.rerender("workspace");
      expect(h.container.querySelector('[data-state="suggested"]')).not.toBeNull();
    } finally {
      await h.close();
      context.githubStatus = null;
    }
  });

  test("GitHub starts on one click, visibly waits, ignores a second click, and confirms a binding", async () => {
    allowGitHub();
    context.githubStatus = null;
    getGitHubApp.mockClear();
    refreshGitHub.mockClear();
    let resolveStatus!: (value: Awaited<ReturnType<typeof getGitHubApp>>) => void;
    getGitHubApp.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        }),
    );
    const h = await render(false, githubItem, githubItem, false, "workspace", githubNotice);
    try {
      await act(async () => button(h.container, "Connect GitHub App").click());
      const waiting = button(h.container, "Opening GitHub…");
      expect(waiting.disabled).toBe(true);
      expect(getGitHubApp).toHaveBeenCalledTimes(1);
      await act(async () => waiting.click());
      expect(getGitHubApp).toHaveBeenCalledTimes(1);
      expect(getGitHubApp).toHaveBeenCalledWith("workspace", {
        returnPath: "/workspaces/workspace/sessions/session",
      });
      await act(async () => {
        resolveStatus({ status: "bound", configured: true, linkUrl: "" });
      });
      expect(h.container.querySelector('[data-state="complete"]')).not.toBeNull();
      expect(h.container.textContent).toContain("Connected to this workspace");
      expect(refreshGitHub).toHaveBeenCalledTimes(1);
    } finally {
      await h.close();
    }
  });

  test("a BFCache return unlocks GitHub and ignores an old pending status response", async () => {
    allowGitHub();
    context.githubStatus = null;
    refreshGitHub.mockClear();
    let resolveOldStatus!: (value: Awaited<ReturnType<typeof getGitHubApp>>) => void;
    getGitHubApp.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldStatus = resolve;
        }),
    );
    const h = await render(false, githubItem, githubItem, false, "workspace", githubNotice);
    try {
      await act(async () => button(h.container, "Connect GitHub App").click());
      expect(button(h.container, "Opening GitHub…").disabled).toBe(true);
      await act(async () => {
        const restored = new Event("pageshow") as PageTransitionEvent;
        Object.defineProperty(restored, "persisted", { value: true });
        window.dispatchEvent(restored);
      });
      expect(button(h.container, "Connect GitHub App").disabled).toBe(false);
      expect(refreshGitHub).toHaveBeenCalledWith("workspace");
      await act(async () => resolveOldStatus({ status: "bound", configured: true, linkUrl: "" }));
      expect(h.container.querySelector('[data-state="suggested"]')).not.toBeNull();
      getGitHubApp.mockImplementationOnce(async () => ({
        status: "bound",
        configured: true,
        linkUrl: "",
      }));
      await act(async () => button(h.container, "Connect GitHub App").click());
      expect(h.container.querySelector('[data-state="complete"]')).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  test("GitHub's failed start offers a retry in the existing dialog", async () => {
    allowGitHub();
    getGitHubApp.mockImplementationOnce(async () => {
      throw new Error("Temporary status failure");
    });
    const h = await render(false, githubItem, githubItem, false, "workspace", githubNotice);
    try {
      await act(async () => button(h.container, "Connect GitHub App").click());
      expect(h.container.textContent).toContain("Temporary status failure");
      expect(button(h.container, "Try again")).toBeDefined();
    } finally {
      await h.close();
    }
  });

  const allowConnecting = () => {
    context.accessContext.workspaceGrants = [
      {
        workspaceId: "workspace",
        permissions: [
          "connections:read",
          "connections:write",
          "capabilities:manage",
          "sessions:control",
        ],
      },
    ];
  };
  const readOnlyGrant = () => {
    context.accessContext.workspaceGrants = [
      { workspaceId: "workspace", permissions: ["connections:read"] },
    ];
  };

  test("a member who may not connect accounts sees why instead of a Connect button", async () => {
    context.accessContext.workspaceGrants = [
      { workspaceId: "workspace", permissions: ["connections:read", "sessions:control"] },
    ];
    const cached = { ...catalogItem, authKind: "oauth2" as const };
    const definitionNotice = {
      ...item,
      capability: { ...item.capability!, id: "api:integration:mail", name: "Mail" },
    } as AuthNeededItem;
    for (const notice of [item, definitionNotice]) {
      const h = await render(false, cached, cached, false, "workspace", notice);
      try {
        const name = notice.capability!.name;
        expect(h.container.textContent).toContain(
          `${name} can't be connected from here. Ask whoever manages this app to allow it.`,
        );
        expect(
          [...h.container.querySelectorAll("button")].some((node) =>
            actionName(node).includes(`Connect ${name}`),
          ),
        ).toBe(false);
      } finally {
        await h.close();
      }
    }
    readOnlyGrant();
  });

  test("OAuth CTA retains the live provider name after renamed setup is opened and cancelled", async () => {
    allowConnecting();
    const cached = { ...catalogItem, authKind: "oauth2" as const };
    const h = await render(false, { ...cached, name: "Current Example" }, cached);
    try {
      // The title names the service; the button says only what it does.
      expect(button(h.container, "Connect Current Example").textContent).toBe("Connect");
      await act(async () => button(h.container, "Connect Current Example").click());
      expect(h.container.querySelector("h3")?.textContent).toBe("Current Example");
      await act(async () =>
        h.container
          .querySelector<HTMLButtonElement>('[aria-label="Close connection setup"]')!
          .click(),
      );
      expect(h.container.querySelector('[data-state="suggested"]')).not.toBeNull();
      expect(h.container.querySelector("h3")?.textContent).toBe("Current Example");
      expect(button(h.container, "Connect Current Example").textContent).toBe("Connect");
      expect(createConnection).not.toHaveBeenCalled();
      expect(updateConnection).not.toHaveBeenCalled();
      expect(enableCapability).not.toHaveBeenCalled();
    } finally {
      readOnlyGrant();
      await h.close();
    }
  });
  test("expanded header reflects the live provider identity rather than stale recommendation copy", async () => {
    const h = await render(false, {
      ...catalogItem,
      name: "Current Example",
      providerDomain: "current.example.com",
    });
    await act(async () => button(h.container, "Add API key").click());
    expect(h.container.querySelector("h3")?.textContent).toBe("Current Example");
    expect(h.container.textContent).toContain("current.example.com");
    expect(h.container.textContent).not.toContain("api.example.com");
    expect(h.container.querySelectorAll("h3")).toHaveLength(1);
    await h.close();
  });
  test("first Connect opens the shared centered dialog and cancellation writes nothing", async () => {
    const h = await render();
    expect(h.container.textContent).toContain("You choose what to authorize");
    expect(h.container.querySelector('[data-state="suggested"]')).not.toBeNull();
    await act(async () => button(h.container, "Add API key").click());
    expect(h.container.querySelector('input[type="password"]')).not.toBeNull();
    expect(h.container.querySelectorAll("h3")).toHaveLength(1);
    expect(h.container.textContent).toContain("Connect for workspace");
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.className).toContain("og-session-capability-dialog");
    expect(h.host.querySelector("form")).toBeNull();
    await act(async () => button(h.container, "Cancel").click());
    expect(h.container.querySelector("form")).toBeNull();
    expect(createConnection).not.toHaveBeenCalled();
    expect(enableCapability).not.toHaveBeenCalled();
    await h.close();
  });
  test("an open connection card masks its connected account when read access is revoked", async () => {
    const h = await render(true);
    try {
      await act(async () => button(h.container, "Add API key").click());
      expect(button(h.container, "Add tools").disabled).toBe(false);
      context.accessContext.workspaceGrants = [];
      await h.rerender("workspace");
      expect(
        [...h.container.querySelectorAll("button")].some((node) =>
          node.textContent?.includes("Add tools"),
        ),
      ).toBe(false);
      context.accessContext.workspaceGrants = [
        { workspaceId: "workspace", permissions: ["connections:read"] },
      ];
      await h.rerender("workspace");
      expect(button(h.container, "Add tools").disabled).toBe(false);
    } finally {
      context.accessContext.workspaceGrants = [
        { workspaceId: "workspace", permissions: ["connections:read"] },
      ];
      await h.close();
    }
  });
  test("switching workspace discards the open dialog and its credential draft", async () => {
    const h = await render();
    try {
      await act(async () => button(h.container, "Add API key").click());
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      await h.rerender("other-workspace");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(h.container.querySelector('input[type="password"]')).toBeNull();
      expect(createConnection).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  test("credentials go only to the connection API and success follows enable", async () => {
    const h = await render();
    await act(async () => button(h.container, "Add API key").click());
    const input = h.container.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "secret-for-provider-only");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () =>
      h.container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(enableCapability).toHaveBeenCalledTimes(1);
    expectConnected(h.container);
    expect(h.container.querySelector('[data-state="complete"]')).not.toBeNull();
    expect(continueAfterCapabilitySetup.mock.calls).toEqual([
      ["workspace", "session", { capabilityId: "example" }],
    ]);
    expect(h.container.querySelector("button")).toBeNull();
    expect(h.container.textContent).not.toContain("secret-for-provider-only");
    await h.close();
  });
  test.each(["workspace", "private"] as const)(
    "a personal account attaches tools without a conversation grant (%s)",
    async (visibility) => {
      const h = await render(true, catalogItem, catalogItem, true, visibility);
      try {
        await act(async () => button(h.container, "Add API key").click());
        const dialog = document.querySelector("[role=dialog]");
        expect(dialog?.textContent).toContain(
          "Your messages and personal automations can use this account.",
        );
        expect(dialog?.querySelector("input[type=checkbox]")).toBeNull();
        const add = button(h.container, "Add tools");
        expect(add.disabled).toBe(false);
        await act(async () => add.click());
        expect(createConnection).not.toHaveBeenCalled();
        expectConnected(h.container);
        expect(continueAfterCapabilitySetup).toHaveBeenCalledTimes(1);
      } finally {
        await h.close();
      }
    },
  );
  test("retry after a partial save reuses the persisted Connection", async () => {
    const h = await render();
    enableCapability.mockImplementationOnce(async () => {
      throw new Error("Enable failed");
    });
    await act(async () => button(h.container, "Add API key").click());
    const input = h.container.querySelector('input[type="password"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "fixture-credential",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = async () => {
      await act(async () => {
        h.container
          .querySelector("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
    };
    await submit();
    expect(h.container.textContent).toContain("Enable failed");
    expect(h.container.querySelector('[data-state="complete"]')).toBeNull();
    // A failed setup keeps its own error state and never wakes the agent.
    expect(continueAfterCapabilitySetup).not.toHaveBeenCalled();
    await submit();
    expect(createConnection).toHaveBeenCalledTimes(1);
    expect(updateConnection).toHaveBeenCalledTimes(1);
    expectConnected(h.container);
    expect(continueAfterCapabilitySetup).toHaveBeenCalledTimes(1);
    await h.close();
  });
});
