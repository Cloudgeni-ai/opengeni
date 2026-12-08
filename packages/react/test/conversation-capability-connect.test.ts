import { describe, expect, test } from "bun:test";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import type { Permission } from "@opengeni/sdk";
import {
  addedSetupServer,
  inChatConnectDecision,
  isAgentCapabilityRequest,
  isServerAddRequest,
  type InChatConnectSupport,
} from "../src/components/conversation-capability-connect";
import type { AuthNeededItem } from "../src/timeline";

const mail = CapabilityCatalogItem.parse({
  id: "mcp:mail",
  name: "Mail",
  kind: "mcp",
  source: "built_in",
  authKind: "oauth2",
});
/** A reviewed catalog OAuth integration a person may turn on for their own account. */
const reviewed = CapabilityCatalogItem.parse({
  id: "mcp:mail",
  name: "Mail",
  kind: "mcp",
  source: "built_in",
  authKind: "oauth2",
  runtime: { available: true, notes: null },
});
const keyed = CapabilityCatalogItem.parse({
  id: "mcp:keyed",
  name: "Keyed",
  kind: "mcp",
  source: "built_in",
  authKind: "api_key",
});

function request(overrides: Partial<AuthNeededItem> = {}): AuthNeededItem {
  return {
    kind: "auth-needed",
    id: "event-1",
    turnId: "turn-1",
    serverId: "opengeni-capability",
    source: "capability",
    providerDomain: "mail.example",
    connectionId: null,
    reason: "not_connected",
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    capability: {
      id: "mcp:mail",
      name: "Mail",
      kind: "mcp",
      source: "built_in",
      action: "connect",
      rationale: "Read the inbox.",
      requiredVariables: [],
    },
    occurredAt: "2026-10-25T09:00:00.000Z",
    ...overrides,
  } as AuthNeededItem;
}

const CONNECT: Permission[] = [
  "sessions:control",
  "connections:read",
  "connections:write",
  "capabilities:manage",
];

function ready(
  permissions: Permission[],
  items: CapabilityCatalogItem[] = [mail, keyed],
): InChatConnectSupport {
  return {
    status: "ready",
    permissions: new Set(permissions),
    catalog: new Map(items.map((item) => [item.id, item])),
  };
}

describe("isAgentCapabilityRequest", () => {
  test("an agent's catalog card is a capability request", () => {
    expect(isAgentCapabilityRequest(request())).toBe(true);
  });

  test("host-managed, custom-setup, unavailable and own-flow cards are not", () => {
    expect(isAgentCapabilityRequest(request({ authoritySource: "host" }))).toBe(false);
    expect(isAgentCapabilityRequest(request({ capability: null }))).toBe(false);
    expect(isAgentCapabilityRequest(request({ reason: "unsupported_auth" }))).toBe(false);
    expect(isAgentCapabilityRequest(request({ reason: "personal_authority_unavailable" }))).toBe(
      false,
    );
    expect(
      isAgentCapabilityRequest(
        request({
          setupRequest: { name: "Custom", url: "https://mcp.example/mcp" } as never,
        }),
      ),
    ).toBe(false);
    for (const id of ["api:connected-machine", "api:github-app", "mcp:codex_apps"]) {
      expect(
        isAgentCapabilityRequest(request({ capability: { ...request().capability!, id } })),
      ).toBe(false);
    }
  });
});

describe("inChatConnectDecision", () => {
  test("offers the shared card when the grant covers every setup step", () => {
    expect(inChatConnectDecision(request(), ready(CONNECT), true)).toEqual({
      kind: "card",
      item: mail,
      personalOnly: false,
    });
  });

  test("leaves the default row while loading or when the proxy owns chat setup", () => {
    expect(inChatConnectDecision(request(), { status: "loading" }, true).kind).toBe("default");
    expect(inChatConnectDecision(request(), { status: "failed", retry() {} }, true).kind).toBe(
      "default",
    );
    expect(inChatConnectDecision(request(), ready(CONNECT), false).kind).toBe("default");
  });

  test("host-managed connections keep their own row", () => {
    expect(
      inChatConnectDecision(request({ authoritySource: "host" }), ready(CONNECT), true).kind,
    ).toBe("default");
  });

  test("non-OAuth and unknown capabilities keep the default row", () => {
    const keyedRequest = request({
      capability: { ...request().capability!, id: "mcp:keyed", action: "add_credentials" },
    });
    expect(inChatConnectDecision(keyedRequest, ready(CONNECT), true).kind).toBe("default");
    expect(inChatConnectDecision(request(), ready(CONNECT, [keyed]), true).kind).toBe("default");
  });

  test("a person without connect authority sees that setup is unavailable here", () => {
    const conversationOnly: Permission[] = ["sessions:read", "sessions:control"];
    expect(inChatConnectDecision(request(), ready(conversationOnly), true).kind).toBe(
      "unavailable",
    );
  });

  test("a card for a connection this deployment cannot start offers no Connect", () => {
    // An earlier card stays in the chat after the operator switches setup off
    // (or when the provider needs an operator OAuth client that is missing).
    const unconnectable = CapabilityCatalogItem.parse({
      ...reviewed,
      runtime: { available: true, notes: null, operatorOAuthClient: { configured: false } },
    });
    expect(inChatConnectDecision(request(), ready(CONNECT, [unconnectable]), true).kind).toBe(
      "unavailable",
    );
    // An integration that is already on keeps its card.
    expect(
      inChatConnectDecision(request(), ready(CONNECT, [{ ...unconnectable, enabled: true }]), true)
        .kind,
    ).toBe("card");
  });

  test("a member with connections:write can turn on an integration that is not on yet", () => {
    expect(
      inChatConnectDecision(
        request(),
        ready(["sessions:control", "connections:read", "connections:write"]),
        true,
      ).kind,
    ).toBe("card");
  });

  test("an enabled capability needs no capabilities:manage", () => {
    const enabled = { ...mail, enabled: true };
    expect(
      inChatConnectDecision(
        request(),
        ready(["sessions:control", "connections:read", "connections:write"], [enabled]),
        true,
      ).kind,
    ).toBe("card");
  });

  test("connections:personal offers only the person's own account", () => {
    const narrow: Permission[] = ["sessions:control", "connections:personal"];
    expect(inChatConnectDecision(request(), ready(narrow, [reviewed]), true)).toEqual({
      kind: "card",
      item: reviewed,
      personalOnly: true,
    });
    // Each person's own account is already the binding: nothing to enable.
    const personalBinding = {
      ...mail,
      enabled: true,
      connectionRef: {
        providerDomain: "mail.example",
        kind: "oauth2",
        subjectScope: "subject" as const,
      },
    };
    expect(inChatConnectDecision(request(), ready(narrow, [personalBinding]), true)).toEqual({
      kind: "card",
      item: personalBinding,
      personalOnly: true,
    });
  });

  test("connections:personal never covers unreviewed, unavailable or shared setups", () => {
    const narrow: Permission[] = ["sessions:control", "connections:personal"];
    const custom = { ...reviewed, source: "manual" as const };
    const unavailable = { ...reviewed, runtime: { available: false, notes: null } };
    const untrusted = { ...reviewed, source: "registry" as const };
    for (const item of [custom, unavailable, untrusted, mail])
      expect(inChatConnectDecision(request(), ready(narrow, [item]), true).kind).toBe(
        "unavailable",
      );
    // Without chat control the card cannot add the tools to this chat.
    expect(
      inChatConnectDecision(request(), ready(["connections:personal"], [reviewed]), true).kind,
    ).toBe("unavailable");
  });

  test("an explicit grant does not treat workspace:admin as connect authority", () => {
    expect(
      inChatConnectDecision(
        request(),
        {
          status: "ready",
          permissions: new Set<Permission>(["sessions:control", "workspace:admin"]),
          permissionMode: "explicit",
          catalog: new Map([[reviewed.id, reviewed]]),
        },
        true,
      ).kind,
    ).toBe("unavailable");
  });

  test("a shared workspace account needs only read and chat control", () => {
    const shared = {
      ...mail,
      enabled: true,
      connectionRef: {
        connectionId: "connection-1",
        providerDomain: "mail.example",
        kind: "mcp-oauth",
        subjectScope: "workspace" as const,
      },
    };
    const personal = {
      ...shared,
      connectionRef: { ...shared.connectionRef, subjectScope: "subject" as const },
    };
    const readOnly: Permission[] = ["sessions:control", "connections:read"];
    expect(inChatConnectDecision(request(), ready(readOnly, [shared]), true).kind).toBe("card");
    expect(inChatConnectDecision(request(), ready(readOnly, [personal]), true).kind).toBe(
      "unavailable",
    );
  });
});

describe("reviewed integrations (Outlook Mail, OneDrive, ...)", () => {
  const outlook = request({
    providerDomain: "graph.microsoft.com",
    capability: {
      id: "api:integration:microsoft-outlook-mail",
      name: "Outlook Mail",
      kind: "api",
      source: "built_in",
      action: "connect",
      rationale: "Read the newest emails.",
      requiredVariables: [],
    },
  });

  test("connecting your own account is enough; no integration management needed", () => {
    for (const own of [
      ["sessions:control", "connections:read", "connections:write"],
      // The per-user embed default: no connections:read or connections:write.
      ["sessions:control", "connections:personal"],
    ] satisfies Permission[][]) {
      // Not in the workspace catalog: the card stands for the person's own account.
      expect(inChatConnectDecision(outlook, ready(own, []), true)).toEqual({
        kind: "integration",
        capabilityId: "api:integration:microsoft-outlook-mail",
        name: "Outlook Mail",
      });
    }
  });

  test("without the right to connect accounts here it says so instead of a dead end", () => {
    const readOnly: Permission[] = ["sessions:control", "connections:read"];
    expect(inChatConnectDecision(outlook, ready(readOnly), true).kind).toBe("unavailable");
    // Connecting without chat control could not add the tools or continue.
    expect(inChatConnectDecision(outlook, ready(["connections:personal"]), true).kind).toBe(
      "unavailable",
    );
  });

  test("hosts that own chat setup keep the default row", () => {
    expect(inChatConnectDecision(outlook, ready(CONNECT), false).kind).toBe("default");
  });
});

describe("a request to add a server", () => {
  const added = CapabilityCatalogItem.parse({
    id: "mcp:internal-tools",
    name: "Internal Tools",
    kind: "mcp",
    source: "manual",
    authKind: "oauth2",
    endpointUrl: "https://mcp.example.test/mcp",
  });
  const addServer = (endpointUrl: string) =>
    request({
      capability: null,
      setupRequest: {
        kind: "mcp",
        name: "Internal Tools",
        endpointUrl,
        rationale: "Find the records.",
      } as never,
    });

  test("is that server's own card once it is added, as on the web, whatever the case or a trailing slash", () => {
    expect(isServerAddRequest(addServer("https://MCP.example.test/mcp/"))).toBe(true);
    expect(
      inChatConnectDecision(
        addServer("https://MCP.example.test/mcp/"),
        ready(CONNECT, [added]),
        true,
      ),
    ).toEqual({ kind: "card", item: added, personalOnly: false });
  });

  test("keeps its own row until the server is added", () => {
    expect(
      inChatConnectDecision(addServer("https://mcp.example.test/mcp"), ready(CONNECT, [mail]), true)
        .kind,
    ).toBe("default");
    expect(
      inChatConnectDecision(addServer("https://mcp.example.test/mcp"), { status: "loading" }, true)
        .kind,
    ).toBe("default");
    expect(
      addedSetupServer([{ ...added, stale: true }], "https://mcp.example.test/mcp"),
    ).toBeUndefined();
  });

  test("a host-managed or prepared setup is not one", () => {
    expect(
      isServerAddRequest({
        ...addServer("https://mcp.example.test/mcp"),
        authoritySource: "host",
      }),
    ).toBe(false);
    expect(
      isServerAddRequest(
        request({
          capability: null,
          setupRequest: {
            kind: "mcp",
            name: "Internal Tools",
            endpointUrl: "https://mcp.example.test/mcp",
            mcpSetup: {},
          } as never,
        }),
      ),
    ).toBe(false);
  });
});
