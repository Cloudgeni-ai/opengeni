import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { OPENGENI_PERSONAL_SLACK_MCP_URL } from "@opengeni/contracts";
import { OpenGeniClient } from "@opengeni/sdk";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, isValidElement } from "react";
import { createRoot } from "react-dom/client";

import { Sheet } from "@opengeni/react/ui/sheet";
import type {
  AccessContext,
  ConnectionMetadata,
  SlackInstallationBinding,
} from "@opengeni/react/app/types";
import { IntegrationSheetBody } from "./integration-sheet";
import type {
  IntegrationChoiceOption,
  IntegrationToggleOption,
  IntegrationViewModel,
} from "@opengeni/react/app/components/capabilities/integration-view-model";

const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const PERSONAL_CONNECTION_ID = "11111111-1111-4111-8111-111111111111";

// The adapter reads everything through the app context; swap it per case.
const mutableContext: { current: Record<string, unknown> } = { current: {} };
mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => {
    const client = mutableContext.current.client as Record<string, unknown>;
    client.listAvailableOpenGeniSlackBots ??= async () => ({
      connections: [],
      organizationSharedConnectionIds: [],
    });
    client.getOpenGeniSlackBotOrganizationAccess ??= async () => ({
      enabled: false,
      generation: 0,
    });
    client.connectTransport ??= () =>
      new OpenGeniClient({
        baseUrl: "http://localhost:3000",
        fetch: async () => {
          throw new Error("Unexpected Connect request in Slack presentation test");
        },
      }).connectTransport();
    return mutableContext.current;
  },
}));

// Radix portals do not mount under happy-dom; render dialog frames inline so
// the reaction-channel dialog's real body can be exercised.
mock.module("@opengeni/react/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? <div data-dialog>{children}</div> : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: React.ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: React.ReactNode }) => <footer>{children}</footer>,
  DialogHeader: ({ children }: { children?: React.ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: React.ReactNode }) => <h2>{children}</h2>,
}));

const {
  localConnectedSlackPreview,
  SLACK_PERSONAL_PERMISSION_SENTENCE,
  slackBotDocumentDestinationAuthority,
  slackBotPersistableDestinationAuthority,
  useSlackIntegration,
} = await import("./use-slack-integration");

beforeAll(() => {
  GlobalRegistrator.register({ url: "http://localhost:3000" });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

function accessContext(permissions: string[]): AccessContext {
  return {
    mode: "managed",
    subjectId: "subject-a",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId: WORKSPACE_ID,
        accountId: ACCOUNT_ID,
        subjectId: "subject-a",
        permissions,
      },
    ],
    defaultAccountId: ACCOUNT_ID,
    defaultWorkspaceId: WORKSPACE_ID,
  } as unknown as AccessContext;
}

function appContext(permissions: string[]): Record<string, unknown> {
  return {
    client: {},
    accessContext: accessContext(permissions),
    workspaces: [{ id: WORKSPACE_ID, settings: {} }],
    captureWorkspaceInvocation: (workspaceId: string) => ({ workspaceId, revision: 1 }),
    ownsWorkspaceInvocation: () => true,
    updateWorkspaceSettings: async () => null,
  };
}

/** A verified bot connection plus its active installation binding. */
function installedBot(): { bot: ConnectionMetadata; binding: SlackInstallationBinding } {
  const bot = localConnectedSlackPreview("?previewSlack=connected", WORKSPACE_ID, true)!.bot;
  const now = new Date().toISOString();
  return {
    bot,
    binding: {
      id: "44444444-4444-4444-8444-444444444444",
      accountId: ACCOUNT_ID,
      accountName: "CloudGeni",
      workspaceId: WORKSPACE_ID,
      workspaceName: "Main",
      connectionId: bot.id,
      connectionStatus: "active",
      connectionVersion: bot.version,
      slackTeamId: "T_CLOUDGENI_PREVIEW",
      slackTeamName: "CloudGeni",
      botId: "B_CLOUDGENI_PREVIEW",
      botUserId: "U_CLOUDGENI_PREVIEW",
      botDisplayName: "Opengeni",
      state: "active",
      quarantineReason: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
  };
}

function personalConnection(): ConnectionMetadata {
  const now = new Date().toISOString();
  return {
    id: PERSONAL_CONNECTION_ID,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    subjectId: "subject-a",
    providerDomain: "slack.com",
    kind: "oauth2",
    status: "active",
    grantedScopes: ["search:read.public", "chat:write"],
    expiresAt: null,
    lastRefreshAt: now,
    lastUsedAt: now,
    lastError: null,
    version: 1,
    metadata: { mcpUrl: OPENGENI_PERSONAL_SLACK_MCP_URL },
    createdBySubjectId: "subject-a",
    updatedBySubjectId: "subject-a",
    createdAt: now,
    updatedAt: now,
  } as ConnectionMetadata;
}

async function renderAdapter({
  permissions,
  connections,
  bindings,
  contextOverride,
  sheetOpen = false,
}: {
  permissions: string[];
  connections: ConnectionMetadata[];
  bindings: SlackInstallationBinding[];
  contextOverride?: Record<string, unknown>;
  sheetOpen?: boolean;
}): Promise<{
  model: IntegrationViewModel;
  dialogs: () => React.ReactNode;
  unmount: () => Promise<void>;
}> {
  mutableContext.current = contextOverride ?? appContext(permissions);
  let captured: IntegrationViewModel | null = null;
  let dialogs: React.ReactNode;
  function Probe() {
    const adapter = useSlackIntegration({
      workspaceId: WORKSPACE_ID,
      items: [],
      connections,
      connectionsLoaded: true,
      slackInstallationBindings: bindings,
      sheetOpen,
      refresh: async () => {},
      onRuntimeChanged: () => {},
    });
    captured = adapter.model;
    dialogs = adapter.dialogs;
    return null;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<Probe />));
  if (!captured) throw new Error("Slack adapter model was not captured");
  return {
    get model() {
      return captured!;
    },
    dialogs: () => dialogs,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function optionById(model: IntegrationViewModel, id: string) {
  return model.options.find((option) => option.id === id) ?? null;
}

test("an organization administrator can explicitly share the installed bot", async () => {
  const { bot, binding } = installedBot();
  const permissions = ["connections:read", "connections:write", "capabilities:manage"];
  const context = appContext(permissions);
  const access = accessContext(permissions);
  access.accountGrants = [
    { accountId: ACCOUNT_ID, subjectId: "subject-a", permissions: ["account:admin"] },
  ] as AccessContext["accountGrants"];
  const save = mock(
    async (_workspace: string, _connection: string, request: { enabled: boolean }) => ({
      ...request,
      generation: 1,
    }),
  );
  context.accessContext = access;
  context.client = {
    getOpenGeniSlackBotOrganizationAccess: async () => ({ enabled: false, generation: 0 }),
    setOpenGeniSlackBotOrganizationAccess: save,
  };
  const rendered = await renderAdapter({
    permissions,
    connections: [bot],
    bindings: [binding],
    contextOverride: context,
    sheetOpen: true,
  });
  try {
    const option = optionById(rendered.model, "slack-organization-bot") as IntegrationToggleOption;
    expect(option.checked).toBe(false);
    expect(option.disabled).toBe(false);
    await act(async () => option.onChange(true));
    expect(save).toHaveBeenCalledWith(WORKSPACE_ID, bot.id, { enabled: true });
    expect(
      (optionById(rendered.model, "slack-organization-bot") as IntegrationToggleOption).checked,
    ).toBe(true);
  } finally {
    await rendered.unmount();
  }
});

test("workspace administrators can see organization sharing but cannot change it", async () => {
  const { bot, binding } = installedBot();
  const permissions = ["workspace:admin", "connections:read", "connections:write"];
  const context = appContext(permissions);
  const save = mock(async () => ({ enabled: false, generation: 2 }));
  context.client = {
    getOpenGeniSlackBotOrganizationAccess: async () => ({ enabled: true, generation: 1 }),
    setOpenGeniSlackBotOrganizationAccess: save,
  };
  const rendered = await renderAdapter({
    permissions,
    connections: [bot],
    bindings: [binding],
    contextOverride: context,
    sheetOpen: true,
  });
  try {
    const option = optionById(rendered.model, "slack-organization-bot") as IntegrationToggleOption;
    expect(option.checked).toBe(true);
    expect(option.disabled).toBe(true);
    await act(async () => option.onChange(false));
    expect(save).not.toHaveBeenCalled();
  } finally {
    await rendered.unmount();
  }
});

test("an organization administrator can disable sharing while the bot needs reconnecting", async () => {
  const { bot, binding } = installedBot();
  bot.status = "needs_reauth";
  const permissions = ["connections:read", "connections:write", "capabilities:manage"];
  const context = appContext(permissions);
  const access = accessContext(permissions);
  access.accountGrants = [
    { accountId: ACCOUNT_ID, subjectId: "subject-a", permissions: ["account:admin"] },
  ] as AccessContext["accountGrants"];
  context.accessContext = access;
  const save = mock(
    async (_workspace: string, _connection: string, request: { enabled: boolean }) => ({
      ...request,
      generation: 2,
    }),
  );
  context.client = {
    getOpenGeniSlackBotOrganizationAccess: async () => ({ enabled: true, generation: 1 }),
    setOpenGeniSlackBotOrganizationAccess: save,
  };
  const rendered = await renderAdapter({
    permissions,
    connections: [bot],
    bindings: [binding],
    contextOverride: context,
    sheetOpen: true,
  });
  try {
    const option = optionById(rendered.model, "slack-organization-bot") as IntegrationToggleOption;
    expect(option.checked).toBe(true);
    expect(option.disabled).toBe(false);
    await act(async () => option.onChange(false));
    expect(save).toHaveBeenCalledWith(WORKSPACE_ID, bot.id, { enabled: false });
    expect(
      (optionById(rendered.model, "slack-organization-bot") as IntegrationToggleOption).disabled,
    ).toBe(true);
  } finally {
    await rendered.unmount();
  }
});

test("setup conflict survives remount and can be dismissed without clearing other search state", async () => {
  window.history.replaceState(
    null,
    "",
    `/workspaces/${WORKSPACE_ID}/plugins?slack=error&reason=http_409&integration=slack`,
  );
  let rendered = await renderAdapter({
    permissions: ["workspace:admin"],
    connections: [],
    bindings: [],
  });
  try {
    expect(rendered.model.chip.label).toBe("Needs attention");
    expect(rendered.model.notice?.title).toContain("already linked");
    expect(rendered.model.notice?.action).toBeUndefined();
    expect(rendered.model.footer.kind).toBe("locked");
    await rendered.unmount();
    rendered = await renderAdapter({
      permissions: ["workspace:admin"],
      connections: [],
      bindings: [],
    });
    expect(rendered.model.notice?.title).toContain("already linked");
    await act(async () => rendered.model.notice?.onDismiss?.());
    expect(window.location.search).toBe("?integration=slack");
  } finally {
    await rendered.unmount();
    window.history.replaceState(null, "", "/");
  }
});

test("an unverified installation cannot silently become a new setup invitation", async () => {
  const { binding } = installedBot();
  const rendered = await renderAdapter({
    permissions: ["workspace:admin"],
    connections: [],
    bindings: [binding],
  });
  try {
    expect(rendered.model.chip.label).toBe("Needs attention");
    expect(rendered.model.footer.kind).toBe("locked");
  } finally {
    await rendered.unmount();
  }
});

describe("Create Slack app on a self-hosted install without a Slack app", () => {
  const createUrl = "https://api.slack.com/apps?new_app=1&manifest_json=%7B%7D";
  function contextWithSetup(open: boolean): Record<string, unknown> {
    const context = appContext(["workspace:admin"]);
    context.client = {
      getOpenGeniSlackAppSetup: async () =>
        open
          ? {
              open: true,
              createUrl,
              manifest: "{}",
              missingSettings: [
                "OPENGENI_SLACK_CLIENT_ID",
                "OPENGENI_SLACK_CLIENT_SECRET",
                "OPENGENI_SLACK_SIGNING_SECRET",
                "OPENGENI_INTEGRATIONS_ENABLED",
              ],
            }
          : { open: false, createUrl: null, manifest: null, missingSettings: [] },
    };
    return context;
  }

  test("offers Create Slack app, then names the settings that take its values", async () => {
    const opened: unknown[][] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    const rendered = await renderAdapter({
      permissions: ["workspace:admin"],
      connections: [],
      bindings: [],
      sheetOpen: true,
      contextOverride: contextWithSetup(true),
    });
    try {
      await act(async () => {});
      const footer = rendered.model.footer;
      if (footer.kind !== "actions") throw new Error(`unexpected footer ${footer.kind}`);
      expect(footer.primary?.label).toBe("Create Slack app");
      expect(footer.secondary?.label).toBe("Copy manifest");
      expect(rendered.model.notice).toMatchObject({
        tone: "muted",
        title: "Slack isn't set up on this server yet",
      });
      await act(async () => footer.primary?.onClick());
      expect(opened).toEqual([[createUrl, "_blank", "noopener,noreferrer"]]);
      expect(rendered.model.notice?.tone).toBe("waiting");
      expect(rendered.model.notice?.description).toBe(
        "Copy the app's Client ID, Client Secret and Signing Secret (under Basic Information) into OPENGENI_SLACK_CLIENT_ID, OPENGENI_SLACK_CLIENT_SECRET and OPENGENI_SLACK_SIGNING_SECRET. " +
          'Set OPENGENI_INTEGRATIONS_ENABLED to "true". ' +
          "Restart Opengeni, then in Slack choose Retry next to the Request URL under Event Subscriptions.",
      );
    } finally {
      window.open = realOpen;
      await rendered.unmount();
    }
  });

  test("keeps the ordinary Set up when the server offers no app setup", async () => {
    const rendered = await renderAdapter({
      permissions: ["workspace:admin"],
      connections: [],
      bindings: [],
      sheetOpen: true,
      contextOverride: contextWithSetup(false),
    });
    try {
      await act(async () => {});
      expect(rendered.model.footer.kind).toBe("setup");
      expect(rendered.model.notice).toBeUndefined();
    } finally {
      await rendered.unmount();
    }
  });
});

test("a Slack app that can't post as agents says so, with one Update that reinstalls it", async () => {
  const { bot, binding } = installedBot();
  const withoutIdentity = {
    ...bot,
    grantedScopes: bot.grantedScopes.filter((scope) => scope !== "chat:write.customize"),
  };
  const rendered = await renderAdapter({
    permissions: ["workspace:admin"],
    connections: [withoutIdentity],
    bindings: [binding],
    contextOverride: { ...appContext(["workspace:admin"]), client: {} },
  });
  try {
    expect(rendered.model.footer.kind).toBe("connected");
    expect(rendered.model.notice?.title).toBe("Replies show as Opengeni");
    expect(rendered.model.notice?.description).toBe(
      "Agents' names and icons show once Slack is updated.",
    );
    expect(rendered.model.notice?.action?.label).toBe("Update");
    await act(async () => rendered.model.notice?.action?.onClick());
    const fragment = rendered.dialogs() as React.ReactElement<{ children: React.ReactNode[] }>;
    const setup = fragment.props.children.find(
      (child) => isValidElement<{ request?: unknown }>(child) && child.props.request !== undefined,
    ) as React.ReactElement<{
      request: { providerId: string; reconnectAccountId: string };
    }>;
    expect(setup.props.request.providerId).toBe("slack-bot");
    expect(setup.props.request.reconnectAccountId).toBe(bot.id);
  } finally {
    await rendered.unmount();
  }

  // With the grant, nothing to say.
  const granted = await renderAdapter({
    permissions: ["workspace:admin"],
    connections: [bot],
    bindings: [binding],
  });
  try {
    expect(granted.model.notice).toBeUndefined();
  } finally {
    await granted.unmount();
  }
});

test("a sibling installation cannot hide the local bot's reconnect action", async () => {
  const { bot, binding } = installedBot();
  const siblingId = "55555555-5555-4555-8555-555555555555";
  const grants = accessContext(["workspace:admin"]);
  grants.workspaceGrants.push({ ...grants.workspaceGrants[0]!, workspaceId: siblingId });
  const list = mock(async () => [{ ...binding, workspaceId: siblingId }]);
  const install = mock(async (_workspaceId: string, _input: unknown) => ({
    authorizationUrl: "http://localhost:3000/consent",
  }));
  const rendered = await renderAdapter({
    permissions: ["workspace:admin"],
    connections: [{ ...bot, status: "needs_reauth" }],
    bindings: [binding],
    contextOverride: {
      ...appContext(["workspace:admin"]),
      accessContext: grants,
      client: { listSlackInstallationBindings: list, startOpenGeniSlackBotInstall: install },
    },
  });
  try {
    expect(list).not.toHaveBeenCalled();
    expect(rendered.model.footer.kind).toBe("repair");
    expect(rendered.model.notice?.action?.label).toBe("Reconnect Slack");
    await act(async () => rendered.model.notice?.action?.onClick());
    // Reconnect now opens the common Connect setup; it must retain the exact
    // local account, not start a sibling's legacy redirect flow.
    expect(install).not.toHaveBeenCalled();
    const fragment = rendered.dialogs() as React.ReactElement<{ children: React.ReactNode[] }>;
    const setup = fragment.props.children.find(
      (child) => isValidElement<{ request?: unknown }>(child) && child.props.request !== undefined,
    ) as React.ReactElement<{
      request: { providerId: string; reconnectAccountId: string };
    }>;
    expect(setup.props.request.providerId).toBe("slack-bot");
    expect(setup.props.request.reconnectAccountId).toBe(bot.id);
  } finally {
    await rendered.unmount();
    window.history.replaceState(null, "", "/");
  }
});

describe("useSlackIntegration model selection and gating", () => {
  test("personal Slack access describes supported reads without promising workspace search", async () => {
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [personalConnection()],
      bindings: [],
    });
    try {
      expect(rendered.model.access?.items.map((item) => item.name)).toEqual([
        "Channels and DMs your Slack account can access",
        "Send messages as you",
      ]);
      expect(rendered.model.access?.items[1]?.meta).toBe(
        "workspace-wide message search is unavailable",
      );
      expect(JSON.stringify(rendered.model.access)).not.toContain("Everything");
    } finally {
      await rendered.unmount();
    }
  });

  test("a newer shared Slack row does not hide the viewer's own account", async () => {
    const own = personalConnection();
    const shared = {
      ...personalConnection(),
      id: "66666666-6666-4666-8666-666666666666",
      subjectId: null,
      updatedAt: "2099-10-02T00:00:00.000Z",
      createdAt: "2099-10-02T00:00:00.000Z",
    };
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [shared, own],
      bindings: [],
    });
    try {
      expect(rendered.model.connection.find((fact) => fact.label === "Available to")?.value).toBe(
        "Only me",
      );
      expect(rendered.model.connection.some((fact) => fact.label === "Your account")).toBe(true);
      expect(rendered.model.connection.some((fact) => fact.label === "Shared account")).toBe(false);
    } finally {
      await rendered.unmount();
    }
  });

  test("the personal Slack page never uses a stale coworker or another workspace account", async () => {
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [
        { ...personalConnection(), subjectId: "subject-b" },
        { ...personalConnection(), workspaceId: "99999999-9999-4999-8999-999999999999" },
      ],
      bindings: [],
    });
    try {
      expect(rendered.model.chip.label).toBe("Not connected");
      expect(rendered.model.connection.some((fact) => fact.label === "Your account")).toBe(false);
      expect(rendered.model.access).toBeUndefined();
    } finally {
      await rendered.unmount();
    }
  });

  test("admin with an installed bot manages every option", async () => {
    const { bot, binding } = installedBot();
    const rendered = await renderAdapter({
      permissions: ["workspace:admin"],
      connections: [bot],
      bindings: [binding],
    });
    try {
      const { model } = rendered;
      expect(model.chip.label).toBe("Connected");
      expect(model.footer.kind).toBe("connected");
      expect(model.access?.items.some((item) => item.name === "All public channels")).toBe(false);
      expect(
        model.access?.items.some((item) => item.name === "Conversations Opengeni has joined"),
      ).toBe(true);
      const reaction = optionById(model, "slack-reaction") as IntegrationToggleOption;
      expect(reaction.disabled).toBeFalsy();
      expect(reaction.action?.label).toBe("Choose where it works");
      const destination = optionById(
        model,
        "slack-knowledge-destination",
      ) as IntegrationChoiceOption;
      expect(destination.disabled).toBeFalsy();
      const publication = optionById(model, "slack-publication") as IntegrationToggleOption;
      expect(publication.action?.label).toBe("Configure");
    } finally {
      await rendered.unmount();
    }
  });

  test("connections:write Member gets their own Slack view, not the workspace bot", async () => {
    const { bot, binding } = installedBot();
    const rendered = await renderAdapter({
      permissions: ["connections:read", "connections:write"],
      connections: [bot],
      bindings: [binding],
    });
    try {
      const { model } = rendered;
      // Installing, reconnecting or disconnecting the workspace bot is integration
      // administration (capabilities:manage); a Member connects their own account.
      expect(model.chip.label).not.toBe("Connected");
      expect(model.footer.kind).not.toBe("connected");
      expect(model.options).toHaveLength(0);
    } finally {
      await rendered.unmount();
    }
  });

  test("integration manager without a bot can install it", async () => {
    const rendered = await renderAdapter({
      permissions: ["connections:write", "capabilities:manage"],
      connections: [],
      bindings: [],
    });
    try {
      expect(rendered.model.chip.label).toBe("Not connected");
      expect(rendered.model.footer.kind).toBe("setup");
      if (rendered.model.footer.kind === "setup") {
        expect(rendered.model.footer.disabled).toBeFalsy();
      }
    } finally {
      await rendered.unmount();
    }
  });

  test("admin without a bot gets the same setup footer", async () => {
    const rendered = await renderAdapter({
      permissions: ["workspace:admin"],
      connections: [],
      bindings: [],
    });
    try {
      expect(rendered.model.chip.label).toBe("Not connected");
      expect(rendered.model.footer.kind).toBe("setup");
    } finally {
      await rendered.unmount();
    }
  });

  test("plain member with an installed bot gets the personal permission sentence", async () => {
    const { bot, binding } = installedBot();
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [bot],
      bindings: [binding],
    });
    try {
      const { model } = rendered;
      expect(model.chip.label).toBe("Set up by an admin");
      expect(model.options).toHaveLength(0);
      expect(model.footer).toEqual({
        kind: "locked",
        message: SLACK_PERSONAL_PERMISSION_SENTENCE,
      });
    } finally {
      await rendered.unmount();
    }
  });

  test("plain member without a bot still gets the truthful permission sentence", async () => {
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [],
      bindings: [],
    });
    try {
      expect(rendered.model.footer).toEqual({
        kind: "locked",
        message: SLACK_PERSONAL_PERMISSION_SENTENCE,
      });
    } finally {
      await rendered.unmount();
    }
  });

  test("a subject-owned personal status renders without exposing its private row id", async () => {
    const rendered = await renderAdapter({
      permissions: ["sessions:create"],
      connections: [personalConnection()],
      bindings: [],
    });
    try {
      expect(rendered.model.notice?.title).toBe("Account connected; Slack tools are not enabled");
      expect(rendered.model.notice?.description).toContain("capability-management permission");
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () =>
        root.render(
          <Sheet open>
            <IntegrationSheetBody model={rendered.model} />
          </Sheet>,
        ),
      );
      try {
        const sheet = document.querySelector('[data-integration-sheet="slack"]')!;
        expect(sheet.textContent).toContain("Your account");
        expect(sheet.textContent).toContain(SLACK_PERSONAL_PERMISSION_SENTENCE);
        expect(sheet.textContent).not.toContain(PERSONAL_CONNECTION_ID);
        const buttons = [...sheet.querySelectorAll("button")].map((node) =>
          node.textContent?.trim(),
        );
        expect(buttons).not.toContain("Disconnect");
      } finally {
        await act(async () => root.unmount());
        container.remove();
      }
    } finally {
      await rendered.unmount();
    }
  });
});

describe("Slack channel routing", () => {
  test("shows where each channel starts work, and says so when nothing is chosen", async () => {
    const { bot, binding } = installedBot();
    const listChannels = mock(async () => ({
      channels: [
        { id: "C_ROUTED", name: "eng-platform", isPrivate: false },
        { id: "C_UNSET", name: "random", isPrivate: false },
      ],
      nextCursor: null,
    }));
    const listRoutes = mock(async () => ({
      routingEnabled: true,
      routes: [
        {
          slackChannelId: "C_ROUTED",
          targetWorkspaceId: "11111111-1111-4111-8111-111111111111",
          targetWorkspaceName: "Platform",
          source: "admin" as const,
          updatedAt: new Date(0).toISOString(),
        },
      ],
    }));
    mutableContext.current = {
      ...appContext(["workspace:admin"]),
      client: {
        listOpenGeniSlackReactionChannels: listChannels,
        listOpenGeniSlackChannelRoutes: listRoutes,
      },
      accessContext: accessContext(["workspace:admin"]),
    };
    let adapter: ReturnType<typeof useSlackIntegration> | null = null;
    function Probe() {
      adapter = useSlackIntegration({
        workspaceId: WORKSPACE_ID,
        items: [],
        connections: [bot],
        connectionsLoaded: true,
        slackInstallationBindings: [binding],
        sheetOpen: true,
        refresh: async () => {},
        onRuntimeChanged: () => {},
      });
      return <>{adapter.dialogs}</>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const access = adapter!.model.access;
      expect(access?.editLabel).toBe("Manage routing");
      const routed = access?.items.find((item) => item.name === "#eng-platform");
      expect(routed?.meta).toContain("starts work in Platform");
      const unset = access?.items.find((item) => item.name === "#random");
      // A channel with no choice is not broken: it asks once and remembers.
      expect(unset?.meta).toContain("asks once, then remembers");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("offers no routing affordance to a member who cannot administer the install", async () => {
    const { bot, binding } = installedBot();
    mutableContext.current = {
      ...appContext(["connections:write"]),
      client: {
        listOpenGeniSlackReactionChannels: mock(async () => ({ channels: [], nextCursor: null })),
        listOpenGeniSlackChannelRoutes: mock(async () => ({ routes: [], routingEnabled: true })),
      },
      accessContext: accessContext(["connections:write"]),
    };
    let adapter: ReturnType<typeof useSlackIntegration> | null = null;
    function Probe() {
      adapter = useSlackIntegration({
        workspaceId: WORKSPACE_ID,
        items: [],
        connections: [bot],
        connectionsLoaded: true,
        slackInstallationBindings: [binding],
        sheetOpen: true,
        refresh: async () => {},
        onRuntimeChanged: () => {},
      });
      return <>{adapter.dialogs}</>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(adapter!.model.access?.editLabel).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
  test("advertises no routing control when routing is switched off", async () => {
    const { bot, binding } = installedBot();
    mutableContext.current = {
      ...appContext(["workspace:admin"]),
      client: {
        listOpenGeniSlackReactionChannels: mock(async () => ({
          channels: [{ id: "C_OFF", name: "general", isPrivate: false }],
          nextCursor: null,
        })),
        // Stored routes exist but do not apply, so the sheet must not imply
        // they do.
        listOpenGeniSlackChannelRoutes: mock(async () => ({
          routingEnabled: false,
          routes: [
            {
              slackChannelId: "C_OFF",
              targetWorkspaceId: "11111111-1111-4111-8111-111111111111",
              targetWorkspaceName: "Platform",
              source: "admin" as const,
              updatedAt: new Date(0).toISOString(),
            },
          ],
        })),
      },
      accessContext: accessContext(["workspace:admin"]),
    };
    let adapter: ReturnType<typeof useSlackIntegration> | null = null;
    function Probe() {
      adapter = useSlackIntegration({
        workspaceId: WORKSPACE_ID,
        items: [],
        connections: [bot],
        connectionsLoaded: true,
        slackInstallationBindings: [binding],
        sheetOpen: true,
        refresh: async () => {},
        onRuntimeChanged: () => {},
      });
      return <>{adapter.dialogs}</>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(adapter!.model.access?.editLabel).toBeUndefined();
      const row = adapter!.model.access?.items.find((item) => item.name === "#general");
      expect(row?.meta).toBe("invited");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("Slack reaction shortcut enablement", () => {
  test("enabling with an empty allowlist routes through the dialog and saves enabled", async () => {
    const { bot, binding } = installedBot();
    const listChannels = mock(async () => ({
      channels: [{ id: "C1", name: "general", isPrivate: false }],
      nextCursor: null,
    }));
    const updateWorkspaceSettings = mock(async () => true);
    mutableContext.current = {
      ...appContext(["workspace:admin"]),
      client: { listOpenGeniSlackReactionChannels: listChannels },
      accessContext: accessContext(["workspace:admin"]),
      workspaces: [
        {
          id: WORKSPACE_ID,
          settings: {
            slackReactionSummon: {
              enabled: false,
              emoji: "genie",
              channelPolicy: { mode: "allowlist", channelIds: [] },
            },
          },
        },
      ],
      updateWorkspaceSettings,
    };
    let adapter: ReturnType<typeof useSlackIntegration> | null = null;
    function Probe() {
      adapter = useSlackIntegration({
        workspaceId: WORKSPACE_ID,
        items: [],
        connections: [bot],
        connectionsLoaded: true,
        slackInstallationBindings: [binding],
        sheetOpen: false,
        refresh: async () => {},
        onRuntimeChanged: () => {},
      });
      return <>{adapter.dialogs}</>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    try {
      const reaction = adapter!.model.options.find(
        (option) => option.id === "slack-reaction",
      ) as IntegrationToggleOption;
      expect(reaction.checked).toBe(false);
      // The enable attempt opens the channel dialog instead of saving disabled.
      await act(async () => reaction.onChange(true));
      expect(updateWorkspaceSettings).not.toHaveBeenCalled();
      // Let the dialog's channel fetch resolve and re-render the list.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]');
      expect(checkbox).not.toBeNull();
      await act(async () => {
        checkbox!.click();
      });
      const save = [...document.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Save",
      )!;
      await act(async () => save.click());
      // The save carries the original enable intent plus the picked channel.
      expect(updateWorkspaceSettings).toHaveBeenCalledTimes(1);
      const [, patch] = updateWorkspaceSettings.mock.calls[0] as unknown as [
        string,
        {
          slackReactionSummon: {
            enabled: boolean;
            channelPolicy: { mode: string; channelIds: string[] };
          };
        },
      ];
      expect(patch.slackReactionSummon.enabled).toBe(true);
      expect(patch.slackReactionSummon.channelPolicy).toEqual({
        mode: "allowlist",
        channelIds: ["C1"],
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("Slack orchestration notices", () => {
  async function renderOptions(
    settings: Record<string, unknown>,
    // When supplied, every write blocks on it, so a test can hold one in flight.
    gate?: Promise<void>,
  ) {
    const { bot, binding } = installedBot();
    const updateWorkspaceSettings = mock(async () => {
      if (gate) await gate;
      return true;
    });
    mutableContext.current = {
      ...appContext(["workspace:admin"]),
      accessContext: accessContext(["workspace:admin"]),
      workspaces: [{ id: WORKSPACE_ID, settings }],
      updateWorkspaceSettings,
    };
    let adapter: ReturnType<typeof useSlackIntegration> | null = null;
    function Probe() {
      adapter = useSlackIntegration({
        workspaceId: WORKSPACE_ID,
        items: [],
        connections: [bot],
        connectionsLoaded: true,
        slackInstallationBindings: [binding],
        sheetOpen: false,
        refresh: async () => {},
        onRuntimeChanged: () => {},
      });
      return <>{adapter.dialogs}</>;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(<Probe />));
    const option = (id: string) =>
      adapter!.model.options.find((candidate) => candidate.id === id) as IntegrationToggleOption;
    const flush = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    return {
      updateWorkspaceSettings,
      flush,
      // Captured once: these are the handlers a stale render already handed
      // out, which is exactly what the in-flight guard has to survive.
      childNotice: option("slack-child-requires-action-notice"),
      goalNotice: option("slack-goal-paused-notice"),
      // Re-read from the current render, for the rendered disabled/busy flags.
      current: (id: string) => option(id),
      patches: () =>
        updateWorkspaceSettings.mock.calls.map(
          (call) =>
            (call as unknown as [string, { slackOrchestrationNotices: Record<string, boolean> }])[1]
              .slackOrchestrationNotices,
        ),
      cleanup: async () => {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  test("both toggles are unchecked for a workspace that never configured them", async () => {
    const rendered = await renderOptions({});
    try {
      expect(rendered.childNotice.label).toBe(
        "Tell me in Slack when a worker I started needs input",
      );
      expect(rendered.goalNotice.label).toBe(
        "Tell me in Slack when a goal pauses for budget or the continuation cap",
      );
      expect(rendered.childNotice.checked).toBe(false);
      expect(rendered.goalNotice.checked).toBe(false);

      // Turning one on writes the whole resolved pair, so a partially stored
      // object can never fail closed and silently switch the other one off.
      await act(async () => rendered.childNotice.onChange(true));
      expect(rendered.patches()).toEqual([{ childRequiresAction: true, goalPaused: false }]);
    } finally {
      await rendered.cleanup();
    }
  });

  test("a stored enable renders checked and leaves the other notice off", async () => {
    const rendered = await renderOptions({ slackOrchestrationNotices: { goalPaused: true } });
    try {
      expect(rendered.goalNotice.checked).toBe(true);
      expect(rendered.childNotice.checked).toBe(false);
      // Enabling the second notice carries the first one forward untouched.
      await act(async () => rendered.childNotice.onChange(true));
      expect(rendered.patches()).toEqual([{ childRequiresAction: true, goalPaused: true }]);
    } finally {
      await rendered.cleanup();
    }
  });

  test("one in-flight write makes both toggles unavailable", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rendered = await renderOptions({}, gate);
    try {
      expect(rendered.current("slack-child-requires-action-notice").disabled).toBe(false);
      expect(rendered.current("slack-goal-paused-notice").disabled).toBe(false);

      // Start a write and leave it hanging on the gate.
      await act(async () => {
        rendered.childNotice.onChange(true);
      });
      const child = rendered.current("slack-child-requires-action-notice");
      const goal = rendered.current("slack-goal-paused-notice");
      expect(child.busy).toBe(true);
      expect(child.disabled).toBe(true);
      // The notice that is NOT being written is unavailable too: a second write
      // would carry this one's pre-write value and revert it.
      expect(goal.busy).toBe(false);
      expect(goal.disabled).toBe(true);

      // Even a handler captured before the write started cannot slip through.
      await act(async () => {
        rendered.goalNotice.onChange(true);
      });
      expect(rendered.updateWorkspaceSettings).toHaveBeenCalledTimes(1);

      release();
      await rendered.flush();
      expect(rendered.patches()).toEqual([{ childRequiresAction: true, goalPaused: false }]);
      expect(rendered.current("slack-child-requires-action-notice").disabled).toBe(false);
      expect(rendered.current("slack-goal-paused-notice").disabled).toBe(false);
    } finally {
      await rendered.cleanup();
    }
  });

  test("a malformed stored value fails closed to both unchecked", async () => {
    const rendered = await renderOptions({
      slackOrchestrationNotices: { childRequiresAction: "true", goalPaused: true },
    });
    try {
      expect(rendered.childNotice.checked).toBe(false);
      expect(rendered.goalNotice.checked).toBe(false);
    } finally {
      await rendered.cleanup();
    }
  });
});

describe("Slack bot knowledge destination coercion", () => {
  test("a legacy stored personal destination displays and persists as workspace", () => {
    expect(
      slackBotDocumentDestinationAuthority({
        documentDestination: { authorityKind: "personal", collectionId: null },
      }),
    ).toBe("workspace");
    expect(slackBotPersistableDestinationAuthority("personal")).toBe("workspace");
    expect(slackBotPersistableDestinationAuthority("workspace")).toBe("workspace");
    expect(slackBotPersistableDestinationAuthority("organization")).toBe("organization");
  });
});
