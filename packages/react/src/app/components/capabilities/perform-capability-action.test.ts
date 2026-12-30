import { describe, expect, mock, test } from "bun:test";
import type { ChatClient } from "@opengeni/sdk";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ConnectionMetadata } from "../../types";
import { performCapabilityAction } from "./perform-capability-action";

const item = CapabilityCatalogItem.parse({
  id: "test-key",
  kind: "mcp",
  source: "manual",
  name: "Test",
  providerDomain: "api.example.com",
  mcpUrl: "https://api.example.com/mcp",
  authKind: "api_key",
  requiredHeaders: ["Authorization"],
  runtime: { available: true },
});
function harness(overrides: Record<string, unknown> = {}) {
  const createConnection = mock(async () => ({
    id: "connection",
    providerDomain: "canonical.example.com",
  }));
  const updateConnection = mock(async () => ({
    id: "existing",
    providerDomain: "canonical.example.com",
  }));
  const enableCapability = mock(
    async (..._args: Parameters<ChatClient<OpenGeniBrowserClient>["enableCapability"]>) => {},
  );
  const options = {
    client: {
      createConnection,
      updateConnection,
      enableCapability,
      ...overrides,
    } as unknown as ChatClient<OpenGeniBrowserClient>,
    workspaceId: "workspace",
    item,
    connections: [] as ConnectionMetadata[],
    canManageSkills: true,
    refresh: mock(async () => {}),
    onRuntimeChanged: mock(() => {}),
    onComplete: mock(async () => {}),
    onSkillRemoval: mock(() => {}),
    returnPathFor: () => "/workspaces/workspace/sessions/session",
    redirect: mock(() => {}),
  };
  return { options, createConnection, updateConnection, enableCapability };
}
const action = {
  type: "api_key" as const,
  item,
  ownership: "workspace" as const,
  headers: { Authorization: "private-input" },
};

describe("shared capability connection lifecycle", () => {
  test("preserves exact Connect returns and native conversation callback paths", async () => {
    const social = CapabilityCatalogItem.parse({
      ...item,
      id: "api:x",
      kind: "api",
      surfaceType: "provider_integration",
      metadata: { providerAdapter: "social", provider: "x" },
    });
    const beginConnect = mock(async () => ({
      nextAction: { type: "authorize", url: "https://provider.example/connect" },
    }));
    const startSocialOAuth = mock(async () => ({
      authorizationUrl: "https://provider.example/native",
    }));
    const h = harness({ beginConnect, startSocialOAuth });
    const socialAction = {
      type: "social_oauth" as const,
      item: social,
      provider: "x" as const,
      ownership: "workspace" as const,
    };
    const returnUrl = "https://HOST.example/settings?x=%2f#integrations";
    await performCapabilityAction(
      { ...h.options, item: social, connectReturnUrl: returnUrl },
      socialAction,
    );
    expect(beginConnect).toHaveBeenCalledWith("workspace", {
      providerId: "x",
      ownership: "workspace",
      returnUrl,
      idempotencyKey: expect.any(String),
    });
    expect(startSocialOAuth).not.toHaveBeenCalled();
    expect(h.options.redirect).toHaveBeenLastCalledWith("https://provider.example/connect");
    await performCapabilityAction({ ...h.options, item: social }, socialAction);
    expect(startSocialOAuth).toHaveBeenCalledWith("workspace", {
      provider: "x",
      ownership: "workspace",
      returnPath: h.options.returnPathFor(),
    });
    expect(h.options.redirect).toHaveBeenLastCalledWith("https://provider.example/native");
  });
  test("enables using the server's canonical connection, never the form's domain", async () => {
    const h = harness();
    await performCapabilityAction(h.options, action);
    expect(h.enableCapability.mock.calls[0]?.[2]).toMatchObject({
      connectionRef: { accountSelection: "all_eligible", providerDomain: "canonical.example.com" },
    });
    expect(h.enableCapability.mock.calls[0]?.[2]?.connectionRef).not.toHaveProperty("connectionId");
    expect(h.options.onComplete).toHaveBeenCalledTimes(1);
  });
  test("connecting an already exact-pinned installation does not convert it into a selector", async () => {
    const h = harness();
    const exact = {
      ...item,
      enabled: true,
      connectionRef: {
        providerDomain: "canonical.example.com",
        kind: "api_key",
        connectionId: "existing",
        subjectScope: "workspace" as const,
      },
    };
    await performCapabilityAction({ ...h.options, item: exact }, { ...action, item: exact });
    expect(h.enableCapability.mock.calls[0]?.[2]?.connectionRef).toMatchObject({
      connectionId: "existing",
    });
    expect(h.enableCapability.mock.calls[0]?.[2]?.connectionRef).not.toHaveProperty(
      "accountSelection",
    );
  });
  test("a failed enable never announces completion and a retry reuses the existing credential", async () => {
    const h = harness();
    h.enableCapability.mockImplementationOnce(async () => {
      throw new Error("Enable unavailable");
    });
    await expect(performCapabilityAction(h.options, action)).rejects.toThrow("Enable unavailable");
    expect(h.options.onComplete).not.toHaveBeenCalled();
    h.options.connections = [
      {
        id: "existing",
        providerDomain: "api.example.com",
        kind: "api_key",
        subjectId: null,
        status: "active",
      } as ConnectionMetadata,
    ];
    await performCapabilityAction(h.options, action);
    expect(h.createConnection).toHaveBeenCalledTimes(1);
    expect(h.updateConnection).toHaveBeenCalledTimes(1);
    expect(h.options.onComplete).toHaveBeenCalledTimes(1);
  });
  test("an unreadable connection list cannot create duplicate credentials", async () => {
    const h = harness();
    await expect(
      performCapabilityAction({ ...h.options, connections: null }, action),
    ).rejects.toThrow("could not be checked");
    expect(h.createConnection).not.toHaveBeenCalled();
  });
  test("a stale credential form cannot silently turn into an unauthenticated enable", async () => {
    const h = harness();
    const changed = { ...item, authKind: "none" as const, requiredHeaders: [] };
    await expect(
      performCapabilityAction({ ...h.options, item: changed }, action),
    ).rejects.toThrow();
    expect(h.enableCapability).not.toHaveBeenCalled();
  });
  test("a failed session attachment leaves setup retryable", async () => {
    const h = harness();
    h.options.onComplete.mockImplementationOnce(async () => {
      throw new Error("Tool selection changed");
    });
    await expect(performCapabilityAction(h.options, action)).rejects.toThrow(
      "Tool selection changed",
    );
    expect(h.enableCapability).toHaveBeenCalledTimes(1);
  });
  test("removes a custom server only when the server says the viewer may", async () => {
    const removeCapabilityInstallation = mock(async () => ({ removed: {} }));
    const removable = { ...item, enabled: true, canRemove: true };
    const h = harness({ removeCapabilityInstallation });
    await performCapabilityAction(
      { ...h.options, item: removable },
      { type: "remove_server", item: removable },
    );
    expect(removeCapabilityInstallation).toHaveBeenCalledWith("workspace", "test-key");
    expect(h.options.refresh).toHaveBeenCalledTimes(1);
    expect(h.options.onRuntimeChanged).toHaveBeenCalledTimes(1);
    expect(h.options.onComplete).toHaveBeenCalledTimes(1);

    for (const canRemove of [false, undefined]) {
      const kept = { ...item, enabled: true, ...(canRemove === undefined ? {} : { canRemove }) };
      await expect(
        performCapabilityAction(
          { ...h.options, item: kept },
          { type: "remove_server", item: kept },
        ),
      ).rejects.toThrow("Ask a workspace admin");
    }
    expect(removeCapabilityInstallation).toHaveBeenCalledTimes(1);
  });
  test("deletes a custom server that is not on instead of removing an installation", async () => {
    const removeCapabilityInstallation = mock(async () => ({ removed: {} }));
    const deleteCustomMcpServer = mock(async () => {});
    const neverConnected = { ...item, enabled: false, canRemove: true };
    const h = harness({ removeCapabilityInstallation, deleteCustomMcpServer });
    await performCapabilityAction(
      { ...h.options, item: neverConnected },
      { type: "remove_server", item: neverConnected },
    );
    expect(deleteCustomMcpServer).toHaveBeenCalledWith("workspace", "test-key");
    expect(removeCapabilityInstallation).not.toHaveBeenCalled();
    expect(h.options.refresh).toHaveBeenCalledTimes(1);
  });

  describe("per-account connector management", () => {
    const gmail = CapabilityCatalogItem.parse({
      id: "mail",
      kind: "mcp",
      source: "manual",
      name: "Mail",
      providerDomain: "mail.example.com",
      mcpUrl: "https://mail.example.com/mcp",
      authKind: "oauth2",
      enabled: true,
      connectionRef: {
        providerDomain: "mail.example.com",
        kind: "oauth2",
        subjectScope: "subject",
      },
      runtime: { available: true },
    });

    test("Remove disconnects exactly that account in its own workspace", async () => {
      const deleteConnection = mock(async () => ({}));
      const disableCapability = mock(async () => {});
      const h = harness({ deleteConnection, disableCapability });
      await performCapabilityAction(
        { ...h.options, item: gmail },
        {
          type: "remove_connection",
          item: gmail,
          connection: { id: "account-2", workspaceId: "personal-workspace" },
        },
      );
      expect(deleteConnection).toHaveBeenCalledTimes(1);
      expect(deleteConnection).toHaveBeenCalledWith("personal-workspace", "account-2");
      // The connector itself stays on.
      expect(disableCapability).not.toHaveBeenCalled();
      expect(h.options.refresh).toHaveBeenCalledTimes(1);
    });

    test("a failed Remove is reported, never announced as done", async () => {
      const deleteConnection = mock(async () => {
        throw new Error("connection not found");
      });
      const h = harness({ deleteConnection });
      await expect(
        performCapabilityAction(
          { ...h.options, item: gmail },
          {
            type: "remove_connection",
            item: gmail,
            connection: { id: "someone-elses", workspaceId: "workspace" },
          },
        ),
      ).rejects.toThrow("connection not found");
      expect(h.options.onComplete).not.toHaveBeenCalled();
    });

    test("Add account signs in a further account instead of refreshing the existing one", async () => {
      const startConnectionOAuth = mock(async (_workspaceId: string, _request: object) => ({
        state: "s",
        authorizationUrl: "https://accounts.example/consent",
      }));
      const h = harness({ startConnectionOAuth });
      await performCapabilityAction(
        { ...h.options, item: gmail },
        { type: "add_oauth_account", item: gmail, ownership: "personal" },
      );
      expect(startConnectionOAuth.mock.calls[0]?.[0]).toBe("workspace");
      expect(startConnectionOAuth.mock.calls[0]?.[1]).toMatchObject({
        mcpUrl: "https://mail.example.com/mcp",
        newAccount: true,
        ownership: "personal",
      });
      expect(startConnectionOAuth.mock.calls[0]?.[1]).not.toHaveProperty("connectionId");
      expect(h.options.redirect).toHaveBeenCalledWith("https://accounts.example/consent");
    });

    test("a further account that signs in on another site asks first", async () => {
      const startConnectionOAuth = mock(async (_workspaceId: string, _request: object) => ({
        state: "s",
        authorizationUrl: "https://accounts.example/consent",
      }));
      const add = {
        type: "add_oauth_account" as const,
        item: gmail,
        ownership: "personal" as const,
      };
      const h = harness({ startConnectionOAuth });
      const agree = mock(async (_host: string) => true);
      expect(
        await performCapabilityAction({ ...h.options, item: gmail, confirmSignIn: agree }, add),
      ).toBe(true);
      expect(agree.mock.calls).toEqual([["accounts.example"]]);
      expect(h.options.redirect).toHaveBeenCalledTimes(1);

      const left = harness({ startConnectionOAuth });
      expect(
        await performCapabilityAction(
          { ...left.options, item: gmail, confirmSignIn: async () => false },
          add,
        ),
      ).toBe(false);
      expect(left.options.redirect).not.toHaveBeenCalled();
    });

    test("signing in again, or on the server's own site, never asks", async () => {
      const ask = mock(async (_host: string) => false);
      const start = (authorizationUrl: string) =>
        mock(async (_workspaceId: string, _request: object) => ({ state: "s", authorizationUrl }));
      const again = harness({ startConnectionOAuth: start("https://accounts.example/consent") });
      await performCapabilityAction(
        { ...again.options, item: gmail, confirmSignIn: ask },
        { type: "reconnect_oauth", item: gmail, connectionId: "account-2", ownership: "personal" },
      );
      expect(again.options.redirect).toHaveBeenCalledTimes(1);

      const own = harness({ startConnectionOAuth: start("https://login.example.com/consent") });
      await performCapabilityAction(
        { ...own.options, item: gmail, confirmSignIn: ask },
        { type: "add_oauth_account", item: gmail, ownership: "personal" },
      );
      expect(own.options.redirect).toHaveBeenCalledTimes(1);
      expect(ask).not.toHaveBeenCalled();
    });

    test("an organization connector that connects people automatically skips sign-in", async () => {
      const automatic = CapabilityCatalogItem.parse({
        ...gmail,
        lifecycle: { status: "ready", readiness: "ready", managedBy: "organization" },
        metadata: {
          organizationConnector: { id: "connector-1", generation: 1, login: "auto_connect" },
        },
      });
      const startConnectionOAuth = mock(async (_workspaceId: string, _request: object) => ({
        state: "s",
        authorizationUrl: "https://accounts.example/consent",
      }));
      const connectWorkspaceOrganizationConnector = mock(
        async (_workspaceId: string, _connectorId: string) => ({ status: "connected" }),
      );
      const h = harness({ startConnectionOAuth, connectWorkspaceOrganizationConnector });
      await performCapabilityAction(
        { ...h.options, item: automatic },
        { type: "reconnect_oauth", item: automatic, connectionId: null, ownership: "personal" },
      );
      expect(connectWorkspaceOrganizationConnector.mock.calls[0]).toEqual([
        "workspace",
        "connector-1",
      ]);
      expect(startConnectionOAuth).not.toHaveBeenCalled();
      expect(h.options.refresh).toHaveBeenCalled();
      expect(h.options.onComplete).toHaveBeenCalled();

      // Refused: the person signs in as usual.
      const refused = harness({
        startConnectionOAuth,
        connectWorkspaceOrganizationConnector: mock(async () => ({
          status: "refused",
          message: "Mail doesn't trust this issuer",
        })),
      });
      await performCapabilityAction(
        { ...refused.options, item: automatic },
        { type: "reconnect_oauth", item: automatic, connectionId: null, ownership: "personal" },
      );
      expect(startConnectionOAuth).toHaveBeenCalledTimes(1);
      expect(refused.options.redirect).toHaveBeenCalledWith("https://accounts.example/consent");
    });

    test("per-account Reconnect re-signs exactly that row, in the workspace that owns it", async () => {
      const startConnectionOAuth = mock(async (_workspaceId: string, _request: object) => ({
        state: "s",
        authorizationUrl: "https://accounts.example/consent",
      }));
      const h = harness({ startConnectionOAuth });
      await performCapabilityAction(
        { ...h.options, item: gmail },
        {
          type: "reconnect_oauth",
          item: gmail,
          connectionId: "account-2",
          ownership: "personal",
          connectionWorkspaceId: "personal-workspace",
        },
      );
      expect(startConnectionOAuth.mock.calls[0]?.[0]).toBe("personal-workspace");
      expect(startConnectionOAuth.mock.calls[0]?.[1]).toMatchObject({ connectionId: "account-2" });
      expect(startConnectionOAuth.mock.calls[0]?.[1]).not.toHaveProperty("newAccount");
    });
  });
});

test("a new key is saved in the workspace that owns the account", async () => {
  for (const [connectionWorkspaceId, savedIn] of [
    ["personal-workspace", "personal-workspace"],
    [undefined, "current"],
  ] as const) {
    const updateConnection = mock(
      async (_workspaceId: string, _connectionId: string, _request: object) => ({}),
    );
    const h = harness({ updateConnection });
    await performCapabilityAction(h.options, {
      type: "reconnect_api_key",
      item: h.options.item,
      connectionId: "account-2",
      ownership: "personal",
      ...(connectionWorkspaceId ? { connectionWorkspaceId } : {}),
      headers: { Authorization: "Bearer new" },
    });
    expect(updateConnection.mock.calls).toEqual([
      [
        savedIn === "current" ? h.options.workspaceId : savedIn,
        "account-2",
        { credential: { headers: { Authorization: "Bearer new" } }, status: "active" },
      ],
    ]);
  }
});

test("Drive actions use the dedicated Connect attempt and never generic OAuth or early enable", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { href: "https://app.example/capabilities" },
      sessionStorage: {
        setItem: (key: string, value: string) => saved.set(key, value),
        getItem: (key: string) => saved.get(key) ?? null,
        removeItem: (key: string) => saved.delete(key),
      },
    },
  });
  try {
    const drive = CapabilityCatalogItem.parse({
      ...item,
      id: "drive",
      authKind: "oauth2",
      mcpUrl: "https://drivemcp.googleapis.com/mcp/v1",
      providerDomain: "drivemcp.googleapis.com",
    });
    const beginConnect = mock(async () => ({
      id: "drive-attempt",
      revision: 1,
      state: "credential_input",
    }));
    const advanceConnectAttempt = mock(async () => ({
      id: "drive-attempt",
      nextAction: { type: "authorize", url: "https://accounts.google.com/consent" },
    }));
    const startConnectionOAuth = mock(async () => {
      throw new Error("Generic OAuth must not run");
    });
    const h = harness({
      beginConnect,
      connectTransport: () => ({ advance: advanceConnectAttempt }),
      startConnectionOAuth,
    });
    await performCapabilityAction(
      { ...h.options, item: drive, connectReturnUrl: "https://app.example/capabilities" },
      {
        type: "reconnect_oauth",
        item: drive,
        ownership: "personal",
        connectionId: "existing",
        connectionWorkspaceId: "account-workspace",
      },
    );
    expect(beginConnect).toHaveBeenCalledWith(
      "account-workspace",
      expect.objectContaining({
        providerId: "google-drive",
        reconnectAccountId: "existing",
        ownership: "personal",
      }),
    );
    expect(startConnectionOAuth).not.toHaveBeenCalled();
    expect(h.enableCapability).not.toHaveBeenCalled();
    expect(h.options.redirect).toHaveBeenCalledWith("https://accounts.google.com/consent");
    expect(saved.size).toBe(1);
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
