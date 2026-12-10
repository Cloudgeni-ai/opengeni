import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { ConnectionHealth } from "@opengeni/react/app/lib/capabilities";
import type { CapabilityCatalogItem, ConnectionMetadata } from "@opengeni/react/app/types";

import { CapabilityTile } from "./capability-tile";
import { FeaturedConnectorTile } from "./featured-connectors";

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function item(overrides: Partial<CapabilityCatalogItem> = {}): CapabilityCatalogItem {
  return {
    id: "mcp:linear",
    kind: "mcp",
    source: "public_registry",
    name: "Linear",
    description: "Issue tracking",
    category: "productivity",
    tags: [],
    homepageUrl: null,
    endpointUrl: null,
    installUrl: null,
    authModel: null,
    providerDomain: "linear.app",
    surfaceType: null,
    transport: null,
    mcpUrl: null,
    authKind: "oauth2",
    credentialFacts: [],
    tier: null,
    provenance: null,
    logoAssetPath: null,
    importBatchId: null,
    stale: false,
    staleAt: null,
    tools: [],
    runtime: { available: true, notes: null },
    lifecycle: { status: "available", readiness: "setup_required", detail: null, managedBy: null },
    actions: [],
    enabled: false,
    enabledReason: null,
    connectionRef: null,
    metadata: {},
    ...overrides,
  } as CapabilityCatalogItem;
}

/** A minimal healthy connection row; health only needs its identity here. */
function connection(): ConnectionMetadata {
  return {
    id: "connection-1",
    accountId: "account-1",
    workspaceId: "workspace-1",
    subjectId: null,
    providerDomain: "linear.app",
    kind: "oauth2",
    status: "active",
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: {},
    createdBySubjectId: null,
    updatedBySubjectId: null,
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  } as unknown as ConnectionMetadata;
}

const CONNECTED: ConnectionHealth = { state: "connected", connection: connection() };
const ATTENTION: ConnectionHealth = {
  state: "attention",
  connection: connection(),
  reason: "signed_out",
};

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

describe("CapabilityTile", () => {
  test("the name and plus use the same full-row setup action", async () => {
    const onQuickConnect = mock(() => {});
    const onOpen = mock(() => {});
    const rendered = await render(
      <>
        <CapabilityTile
          item={item()}
          logoSrc={null}
          onOpen={onOpen}
          onQuickConnect={onQuickConnect}
        />
        <CapabilityTile
          item={item({ id: "mcp:notion", name: "Notion", enabled: true })}
          logoSrc={null}
          health={CONNECTED}
          onOpen={() => {}}
          onQuickConnect={onQuickConnect}
        />
      </>,
    );
    try {
      const tiles = [...rendered.container.querySelectorAll("[data-capability-catalog-tile]")];
      expect(tiles).toHaveLength(2);
      expect(rendered.container.querySelectorAll("button")).toHaveLength(2);
      expect(tiles[0]!.tagName).toBe("BUTTON");
      expect(tiles[0]!.querySelector("button")).toBeNull();
      expect(tiles[0]!.querySelector(".lucide-plus")).not.toBeNull();
      await act(async () => (tiles[0] as HTMLButtonElement).click());
      await act(async () =>
        tiles[0]!
          .querySelector(".lucide-plus")!
          .dispatchEvent(new MouseEvent("click", { bubbles: true })),
      );
      expect(onOpen).toHaveBeenCalledTimes(2);
      expect(onQuickConnect).not.toHaveBeenCalled();
      expect(tiles[1]!.querySelector(".lucide-check")).not.toBeNull();
    } finally {
      await rendered.unmount();
    }
  });

  test("the connection state reaches assistive tech as text, not colour alone", async () => {
    const rendered = await render(
      <>
        <CapabilityTile
          item={item({ id: "mcp:notion", name: "Notion", enabled: true })}
          logoSrc={null}
          health={CONNECTED}
          onOpen={() => {}}
        />
        <CapabilityTile
          item={item({ id: "mcp:sentry", name: "Sentry", enabled: true })}
          logoSrc={null}
          health={ATTENTION}
          onOpen={() => {}}
        />
      </>,
    );
    try {
      const tiles = [...rendered.container.querySelectorAll("[data-capability-catalog-tile]")];
      expect(tiles[0]!.querySelector(".og-capability-catalog-sr-only")?.textContent).toBe(
        "Connected",
      );
      expect(tiles[0]!.textContent).toContain("Connected");
      // An enabled-but-broken connector must never read as a plain green check.
      expect(tiles[1]!.querySelector(".og-capability-catalog-notice")?.textContent).toBe(
        "Needs attention",
      );
      expect(tiles[1]!.textContent).toContain("Needs attention");
    } finally {
      await rendered.unmount();
    }
  });

  test("a connector carried into Personal says which workspace it comes from", async () => {
    const rendered = await render(
      <>
        <CapabilityTile
          item={item({
            id: "mcp:notion",
            name: "Notion",
            enabled: true,
            metadata: {
              personalExtension: { originWorkspaceId: "team", originWorkspaceName: "Team" },
            },
          })}
          logoSrc={null}
          health={CONNECTED}
          onOpen={() => {}}
        />
        <CapabilityTile item={item()} logoSrc={null} onOpen={() => {}} />
      </>,
    );
    try {
      const tiles = [...rendered.container.querySelectorAll("[data-capability-catalog-tile]")];
      expect(tiles[0]!.textContent).toContain("From Team");
      expect(tiles[0]!.textContent).not.toContain("Issue tracking");
      expect(tiles[1]!.textContent).toContain("Issue tracking");
      expect(tiles[1]!.textContent).not.toContain("From ");
    } finally {
      await rendered.unmount();
    }
  });
});

describe("FeaturedConnectorTile", () => {
  test("featured tiles reuse the same single-action catalog row", async () => {
    const onQuickConnect = mock(() => {});
    const rendered = await render(
      <>
        <FeaturedConnectorTile
          item={item()}
          logoSrc={null}
          onOpen={() => {}}
          onQuickConnect={onQuickConnect}
        />
        <FeaturedConnectorTile
          item={item({ id: "mcp:notion", name: "Notion", enabled: true })}
          logoSrc={null}
          health={CONNECTED}
          onOpen={() => {}}
          onQuickConnect={onQuickConnect}
        />
      </>,
    );
    try {
      const tiles = [...rendered.container.querySelectorAll("[data-featured-connector]")];
      expect(tiles).toHaveLength(2);
      expect(tiles[0]!.querySelector("button")!.className).toContain("og-capability-catalog-row");
      expect(tiles[0]!.querySelectorAll("button")).toHaveLength(1);
      expect(tiles[1]!.querySelectorAll("button")).toHaveLength(1);
      expect(tiles[1]!.querySelector(".lucide-check")).not.toBeNull();
      expect(tiles[1]!.textContent).toContain("Connected");
    } finally {
      await rendered.unmount();
    }
  });
});

describe("connectorRowHealth", () => {
  test("a row's detail names the signed-out account, else an address its name doesn't say", async () => {
    const { connectorRowDetail } = await import("./connector-row-health");
    const dynamics = {
      name: "Microsoft Dynamics",
      providerDomain: "opengeni-sales-demo.crm17.dynamics.com",
    };
    expect(connectorRowDetail(dynamics, { state: "none" })).toBe("opengeni-sales-demo");
    expect(
      connectorRowDetail(dynamics, {
        ...ATTENTION,
        connection: { ...connection(), accountLabel: "ops@acme.dev" },
      }),
    ).toBe("ops@acme.dev");
    // The address repeats the name: nothing to add.
    expect(
      connectorRowDetail({ name: "Sentry", providerDomain: "sentry.io" }, ATTENTION),
    ).toBeUndefined();
    expect(
      connectorRowDetail({ name: "Linear", providerDomain: null }, { state: "none" }),
    ).toBeUndefined();
    // A generic host word or a bare domain names no tenant.
    for (const providerDomain of ["mcp.linear.app", "api.atlassian.com", "www.googleapis.com"]) {
      expect(connectorRowDetail({ name: "Other", providerDomain }, ATTENTION)).toBeUndefined();
    }
    expect(
      connectorRowDetail({ name: "Acme", providerDomain: "eu.tools.example.co.uk" }, ATTENTION),
    ).toBe("eu");
  });

  test("a row needing attention names the reason and runs the one repair", async () => {
    const { connectorRowHealth } = await import("./connector-row-health");
    const onRepair = mock(() => {});
    const enabled = item({ enabled: true });
    const row = connectorRowHealth({
      item: enabled,
      health: ATTENTION,
      chip: { label: "Needs attention", tone: "warn" },
      repairable: true,
      busy: false,
      onRepair,
    });
    expect(row.status).toBe("Signed out");
    expect(row.state).toBe("attention");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<>{row.action}</>));
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe("Reconnect");
    await act(async () => button.click());
    expect(onRepair).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();

    // Without access to act on it, the row keeps the plain chip and no action.
    const blocked = connectorRowHealth({
      item: enabled,
      health: ATTENTION,
      chip: { label: "Needs attention", tone: "warn" },
      repairable: false,
      busy: false,
      onRepair,
    });
    expect(blocked).toEqual({ status: "Needs attention", state: "attention" });
  });

  test("Turn on here stays on the row while new setup is blocked", async () => {
    const { connectorRowHealth, connectorRowRepairAction } = await import("./connector-row-health");
    const enabled = item({
      enabled: true,
      connectionRef: { providerDomain: "linear.app", kind: "oauth2", subjectScope: "subject" },
    });
    const own = { ...connection(), subjectId: "me", turnedOnHere: false } as ConnectionMetadata;
    const offHere: ConnectionHealth = { state: "attention", connection: own, reason: "off_here" };
    const row = connectorRowHealth({
      item: enabled,
      health: offHere,
      chip: { label: "Needs attention", tone: "warn" },
      repairable: true,
      busy: false,
      onRepair: () => {},
    });
    expect(row.status).toBe("Off in this workspace");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<>{row.action}</>));
    expect(container.querySelector("button")?.textContent).toBe("Turn on here");
    await act(async () => root.unmount());
    container.remove();
    expect(connectorRowRepairAction(enabled, offHere, { setupUnavailable: true })).toEqual({
      type: "turn_on_here",
      item: enabled,
      connection: own,
    });
    // A new sign-in is setup: while it is blocked the row opens the page instead.
    const signedOut: ConnectionHealth = {
      state: "attention",
      connection: { ...own, status: "needs_reauth", turnedOnHere: true },
      reason: "signed_out",
    };
    expect(connectorRowRepairAction(enabled, signedOut, { setupUnavailable: true })).toBeNull();
    expect(connectorRowRepairAction(enabled, signedOut, { setupUnavailable: false })).toMatchObject(
      { type: "reconnect_oauth", connectionId: "connection-1" },
    );
  });

  test("a working account keeps the Connected chip and offers nothing", async () => {
    const { connectorRowHealth } = await import("./connector-row-health");
    const row = connectorRowHealth({
      item: item({ enabled: true }),
      health: { state: "connected", connection: connection() },
      chip: { label: "Connected", tone: "ok" },
      repairable: true,
      busy: false,
      onRepair: () => {},
    });
    expect(row).toEqual({ status: "Connected", state: "added" });
  });
});
