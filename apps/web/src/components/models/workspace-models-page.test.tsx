import "@/app-host";
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
  AntigravityAccount,
  AntigravityAccountsResponse,
  CursorAccount,
  CursorAccountsResponse,
  CodexAccount,
  CodexAccountsResponse,
  CodexOverviewResponse,
  ConnectionMetadata,
  WorkspaceCodexSubscriptionSource,
} from "@opengeni/sdk";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { ModelsView } from "@opengeni/react/app/lib/models-route";
import { useConsoleSharedQueries } from "@opengeni/react/app/lib/shared-query";
import type { ModelsWorkspace } from "./organization-models-list";

/* ----------------------------------------------------------------------------
   Settings > Models in a workspace: rows, the account page, and the source,
   pick and per-account controls, against a mocked client. Navigation is the
   URL (account/view search params), driven here by a fake navigate.
   -------------------------------------------------------------------------- */

const source: WorkspaceCodexSubscriptionSource = {
  accountId: "organization-a",
  workspaceId: "workspace-a",
  workspaceKind: "shared",
  mode: "automatic",
  effectiveSource: "workspace",
  workspaceAvailable: true,
  organizationAvailable: true,
};

function codexAccount(overrides: Partial<CodexAccount> = {}): CodexAccount {
  return {
    id: "acct-1",
    source: "workspace",
    label: "Team plan",
    email: "team@example.com",
    plan: "pro",
    status: "active",
    active: true,
    allocatorEnabled: true,
    allocatorVersion: 3,
    appsDesignated: false,
    canEnableApps: false,
    ...overrides,
  };
}

function antigravityAccount(overrides: Partial<AntigravityAccount> = {}): AntigravityAccount {
  return {
    id: "google-1",
    scope: "user",
    subject: "user:member",
    email: "personal@example.test",
    label: null,
    plan: "g1-pro-tier",
    status: "active",
    active: false,
    expiresAt: null,
    lastRefreshAt: null,
    signedInAt: null,
    lastError: null,
    allocatorEnabled: true,
    allocatorVersion: 1,
    allocatorUpdatedAt: null,
    usage: null,
    models: [],
    ...overrides,
  };
}

function cursorAccount(overrides: Partial<CursorAccount> = {}): CursorAccount {
  return {
    ...antigravityAccount({ id: "cursor-1", email: "first@example.test", plan: null }),
    models: [{ id: "cursor/composer-2.5", label: "Composer 2.5" }],
    ...overrides,
  } as CursorAccount;
}

function antigravityAccounts(list: AntigravityAccount[]): AntigravityAccountsResponse {
  return {
    accounts: list,
    activeAccountId: null,
    source: "user",
    organizationId: "00000000-0000-4000-8000-000000000001",
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
  };
}

const cachedWindow = {
  used: 90,
  limit: 100,
  remaining: 10,
  percent: 90,
  resetAt: null,
  resetAfterSeconds: null,
  limitWindowSeconds: 604800,
};

function overviewFor(id: string, remaining: number | null): CodexOverviewResponse {
  return {
    accounts: {
      [id]: {
        accountId: id,
        usage: {
          source: "provider",
          fetchedAt: new Date().toISOString(),
          stale: false,
          error: null,
          value:
            remaining === null
              ? null
              : {
                  status: "ok",
                  planType: null,
                  fiveHour: null,
                  weekly: {
                    ...cachedWindow,
                    remaining,
                    used: 100 - remaining,
                    percent: 100 - remaining,
                  },
                  limitReached: false,
                  fetchedAt: new Date().toISOString(),
                },
        },
        resetCredits: {
          source: "none",
          fetchedAt: null,
          stale: false,
          error: null,
          detailState: "unknown",
          detailsComplete: false,
          availableCount: null,
          credits: [],
        },
        canRedeem: false,
        canResumeRedemption: false,
        redemptions: [],
        redemptionAccess: { ownership: "unowned", canClaimUnownedViaReconnect: false },
      },
    },
  };
}

/** Live overview reads (the saved-reading reads that show first are not counted). */
function liveOverviewReads(): number {
  return client.codexOverview.mock.calls.filter((call) => call[1]?.source !== "stored").length;
}

let accounts: CodexAccountsResponse = {
  accounts: [codexAccount({ weekly: cachedWindow })],
  activeAccountId: "acct-1",
  source,
  settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: "acct-1" },
};

const client = {
  getClientConfig: mock(
    async (_options: {
      workspaceId: string;
    }): Promise<{ cursorSubscriptionEnabled?: boolean }> => ({}),
  ),
  listCursorAccounts: mock(
    async (_workspaceId: string): Promise<CursorAccountsResponse> =>
      antigravityAccounts([]) as unknown as CursorAccountsResponse,
  ),
  cursorConnectStart: mock(async (_workspaceId: string, _accountId?: string) => ({
    connectToken: "connect-token",
    authorizationUrl: "https://cursor.example.test/login",
  })),
  cursorConnectPoll: mock(async (_workspaceId: string, _token: string) => ({
    outcome: "other_account" as const,
  })),
  listAntigravityAccounts: mock(async (_workspaceId: string): Promise<unknown> =>
    antigravityAccounts([]),
  ),
  antigravityConnectStart: mock(async (_workspaceId: string, _accountId?: string) => ({
    authorizationUrl: "https://accounts.example.test/consent",
    connectToken: "connect-token",
  })),
  antigravityConnectComplete: mock(
    async (_workspaceId: string, _input: { connectToken: string; code: string }) => ({
      outcome: "connected" as const,
    }),
  ),
  disconnectAntigravityAccount: mock(async (_workspaceId: string, _accountId: string) => ({
    ok: true,
  })),
  listCodexAccounts: mock(async (_workspaceId: string) => accounts),
  codexOverview: mock(async (_workspaceId: string, _options?: { source?: "stored" | "live" }) =>
    overviewFor("acct-1", 75),
  ),
  codexConnectStart: mock(async (_workspaceId: string): Promise<unknown> => {
    throw new Error("Device authorization unavailable in fixture");
  }),
  codexConnectPoll: mock(async (_workspaceId: string, _state: string): Promise<unknown> => ({
    status: "pending",
  })),
  setCodexAccountAllocator: mock(async () => ({})),
  setCodexRotationSettings: mock(async () => ({})),
  disconnectCodexAccount: mock(async () => ({})),
  requestJson: mock(
    async (_method: string, _path: string, _body?: unknown): Promise<unknown> => ({}),
  ),
  getModelConnectionAccess: mock(async (): Promise<unknown> => {
    throw new Error("must not read access for this account");
  }),
  removeModelConnectionFromWorkspace: mock(async (_target: unknown): Promise<void> => undefined),
  listSuperGrokAccounts: mock(async (): Promise<unknown> => ({
    accounts: [],
    activeAccountId: null,
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
  })),
  listConnections: mock(async (): Promise<ConnectionMetadata[]> => []),
  createConnection: mock(
    async (_workspaceId: string, request: Record<string, unknown>): Promise<unknown> => ({
      id: "workspace-key",
      providerDomain: request.providerDomain,
      kind: "api_key",
      subjectId: null,
      status: "active",
      version: 1,
      metadata: request.metadata,
    }),
  ),
  deleteConnection: mock(async (_workspaceId: string, _id: string): Promise<void> => undefined),
  listOrganizationCompatibleEndpoints: mock(async (): Promise<unknown> => ({ endpoints: [] })),
  listClaudeSubscriptionAccounts: mock(async (): Promise<unknown> => ({
    accounts: [],
    activeAccountId: null,
    source: "workspace",
    settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: null },
  })),
  listOrganizationClaudeSubscriptionAccounts: mock(async (): Promise<unknown> => ({
    accounts: [],
    activeAccountId: null,
    source: "organization",
    settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: null },
  })),
  getClaudeSubscriptionAccountUsage: mock(async () => ({
    connected: true,
    credentialVersion: 1,
    windows: [],
    observedAt: null,
    source: null,
    refreshStatus: "not_checked",
    refreshCheckedAt: null,
  })),
  getWorkspaceClaudeSubscriptionUsage: mock(async () => ({
    connected: true,
    credentialVersion: 1,
    windows: [],
    observedAt: null,
    source: null,
    refreshStatus: "not_checked",
    refreshCheckedAt: null,
  })),
  listWorkspaceGatewayCustomModels: mock(async () => ({ models: [] })),
  listWorkspaceOpenRouterCustomModels: mock(async () => ({ models: [] })),
  listWorkspaceOpperCustomModels: mock(async () => ({ models: [] })),
  listWorkspaceClaudeCustomModels: mock(async () => ({ models: [] })),
  getWorkspaceModelCatalog: mock(async () => ({ models: [] })),
  getWorkspaceModelAccessPolicy: mock(async () => ({
    allowedProviders: null,
    allowedModels: null,
  })),
  getWorkspaceModelAccountSettings: mock(async () => ({
    workspaceId: "workspace-a",
    values: {
      rotation: {},
      providers: {},
      crossProviderFailover: false,
      fallbackOrder: {},
      personalConnectionsAllowed: true,
      personalFallbackAllowed: false,
    },
    sources: {
      rotation: "organization",
      providers: "organization",
      crossProviderFailover: "organization",
      fallbackOrder: "organization",
      personalConnectionsAllowed: "organization",
      personalFallbackAllowed: "organization",
    },
    entrySources: { rotation: {}, providers: {}, fallbackOrder: {} },
    locked: [],
    overrides: {
      rotation: null,
      providers: null,
      crossProviderFailover: null,
      fallbackOrder: null,
      personalConnectionsAllowed: null,
      personalFallbackAllowed: null,
    },
    version: 0,
    updatedAt: null,
    canEdit: true,
  })),
  getModelAccountSettingsOverview: mock(async () => ({
    organization: {
      organizationId: "organization-a",
      values: {
        rotation: {},
        providers: {},
        crossProviderFailover: false,
        fallbackOrder: {},
        personalConnectionsAllowed: true,
        personalFallbackAllowed: false,
      },
      locked: [],
      version: 0,
      updatedAt: null,
    },
    workspaces: [],
    nextCursor: null,
  })),
  getOrganizationModelProviderConnection: mock(async (): Promise<unknown> => null),
  upsertOrganizationModelProviderConnection: mock(async (): Promise<unknown> => ({
    id: "org-key",
    status: "active",
    version: 1,
  })),
  getOrganizationAdministrationOverview: mock(async () => ({
    organization: { id: "organization-a", name: "Acme" },
    roles: [],
    workspaces: [
      { id: "workspace-a", name: "Design preview" },
      { id: "workspace-b", name: "Platform" },
    ],
  })),
  updateModelConnectionAccess: mock(async (_target: unknown, policy: unknown) => policy),
  getOwnResourceReach: mock(
    async (_workspaceId: string, resource: { resourceKind: string; resourceId: string }) => ({
      ...resource,
      workspaces: [
        {
          workspaceId: "workspace-personal",
          name: "Personal",
          personal: true,
          current: false,
          on: true,
          alwaysOn: true,
          canChange: false,
        },
        {
          workspaceId: "workspace-a",
          name: "Design preview",
          personal: false,
          current: true,
          on: true,
          alwaysOn: false,
          canChange: true,
        },
      ],
    }),
  ),
  setOwnResourceReach: mock(async (workspaceId: string, request: { on: boolean }) => ({
    workspace: {
      workspaceId,
      name: "Design preview",
      personal: false,
      current: true,
      on: request.on,
      alwaysOn: false,
      canChange: true,
    },
  })),
  listOrganizationProviderCustomModels: mock(async (): Promise<unknown> => ({ models: [] })),
  createOrganizationProviderCustomModel: mock(async (...args: unknown[]): Promise<unknown> => ({
    id: "org-model",
    upstreamModelId: (args[2] as { upstreamModelId: string }).upstreamModelId,
    label: null,
    version: 1,
    createdAt: "2026-10-17T12:00:00.000Z",
    updatedAt: "2026-10-17T12:00:00.000Z",
  })),
  getWorkspaceSubscriptionUsagePools: mock(async (_workspaceId: string) => ({ pools: [] })),
  getOrganizationSubscriptionUsagePools: mock(async (_organizationId: string) => ({ pools: [] })),
  listOrganizationSuperGrokAccounts: mock(async (): Promise<unknown> => ({
    accounts: [],
    activeAccountId: null,
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
  })),
  getBilling: mock(async (_request: { accountId: string }): Promise<unknown> => ({
    mode: "stripe",
    balance: { balanceMicros: 12_500_000, currency: "usd" },
  })),
};

const CREDITS_MODEL = { id: "gpt-credits", label: "GPT credits", cost: "credits" };
const context: {
  client: typeof client;
  clientConfig: {
    billingMode: "disabled" | "stripe";
    models: unknown[];
    claudeSubscriptionEnabled?: boolean;
    antigravitySubscriptionEnabled?: boolean;
    cursorSubscriptionEnabled?: boolean;
    claudeCodeApiKeyEnabled?: boolean;
  };
  accessContext: { accountGrants: { accountId: string; permissions: string[] }[] } | null;
  [key: string]: unknown;
} = {
  client,
  clientConfig: { billingMode: "disabled", models: [] },
  accessContext: null,
  workspaces: [],
  captureWorkspaceInvocation: () => null,
  ownsWorkspaceInvocation: () => false,
  updateWorkspaceSettings: async () => null,
};

let navigateTo: (search: {
  account?: string;
  view?: ModelsView;
  workspace?: string;
}) => void = () => {};
let lastNavigation: { to?: string; search: Record<string, unknown> } | null = null;

mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: () => context }));
mock.module("sonner", () => ({
  toast: { success: mock(() => undefined), error: mock(() => undefined) },
}));
const navigationMock = () => ({
  useNavigate:
    () => (options: { to?: string; search: { account?: string; view?: ModelsView } }) => {
      lastNavigation = options;
      navigateTo(options.search);
    },
  Link: ({ children }: { children: ReactNode }) => <a href="#link">{children}</a>,
});
// The page itself and the shared session pieces it renders both navigate.
mock.module("@tanstack/react-router", navigationMock);
mock.module("@opengeni/react/app/lib/navigation", navigationMock);
mock.module("@/components/default-session-model", () => ({
  DefaultSessionModelPreferenceRow: ({
    describePayer,
  }: {
    describePayer?: (model: Record<string, unknown>) => string;
  }) => (
    <div data-testid="default-model-row">
      Default model{" "}
      {describePayer?.({
        id: "codex/gpt-6-astra",
        label: "GPT-6 Astra",
        provider: "codex",
        providerLabel: "Codex",
        source: "codex",
        cost: "subscription",
        billing: { upstreamPayer: "connected_subscription", metering: "external" },
      })}
    </div>
  ),
}));
// Menus and confirms as plain buttons: the real ones are Radix portals.
mock.module("@opengeni/react/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button type="button" data-menu-item="" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  // The rest of the module, which the toolbar's search and filters import.
  DropdownMenuCheckboxItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuMeta: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  DropdownMenuSeparator: () => null,
}));
mock.module("@opengeni/react/app/components/ui/destructive-confirm", () => ({
  DestructiveConfirm: ({
    open,
    title,
    consequences,
    confirmLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: ReactNode;
    consequences?: ReactNode[];
    confirmLabel?: string;
    onConfirm?: () => unknown;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div data-testid="confirm">
        <p>{title}</p>
        <ul>
          {consequences?.map((item, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- fixed list
            <li key={index}>{item}</li>
          ))}
        </ul>
        <button
          type="button"
          data-confirm=""
          onClick={() =>
            void (async () => {
              await onConfirm?.();
              onOpenChange(false);
            })()
          }
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const { WorkspaceModelsPage } = await import("./workspace-models-page");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

test.each([false, true])(
  "Claude freezes its audience during setup completion (selected=%s)",
  async (selectedBefore) => {
    asOrganizationAdmin();
    context.clientConfig.claudeSubscriptionEnabled = true;
    let finish!: (value: {
      accountId: string;
      connected: boolean;
      credentialVersion: number;
    }) => void;
    const deferred = new Promise<{
      accountId: string;
      connected: boolean;
      credentialVersion: number;
    }>((resolve) => {
      finish = resolve;
    });
    const save = mock(async () => deferred);
    Object.assign(client, { connectOrganizationClaudeSubscriptionSetupToken: save });
    client.getModelConnectionAccess.mockImplementation(async () => ({ policy: openPolicy }));
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:claude_subscription" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Claude subscription");
      await act(async () => button(view.container, /^Setup token$/)!.click());
      await flush();
      const input = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Claude subscription setup token"]',
      )!;
      expect(input).not.toBeNull();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "sk-ant-oat01-synthetic-fixture",
        );
        const propKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
        (input as any)[propKey].onChange({ target: input });
      });
      if (selectedBefore) {
        const selected = [
          ...view.container.querySelectorAll<HTMLElement>('[data-slot="choice-card"]'),
        ].find((card) => card.textContent?.includes("Selected workspaces"))!;
        await act(async () => selected.click());
        await flush();
      }
      const form = input.closest("form")!;
      await act(async () =>
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
      expect(save).toHaveBeenCalledTimes(1);
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>('[data-slot="choice-card"]'),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      expect(selected).not.toBeNull();
      await act(async () => selected.click());
      await flush();
      expect(selected.getAttribute("data-state")).toBe(selectedBefore ? "checked" : "unchecked");
      expect(selected.getAttribute("disabled")).not.toBeNull();
      await act(async () => {
        finish({
          accountId: "10000000-0000-4000-8000-000000000003",
          connected: true,
          credentialVersion: 1,
        });
        await Promise.resolve();
      });
      await flush();
      expect(client.updateModelConnectionAccess).toHaveBeenCalledTimes(selectedBefore ? 1 : 0);
      if (selectedBefore)
        expect(client.updateModelConnectionAccess).toHaveBeenCalledWith(
          {
            scope: "organizations",
            scopeId: "organization-a",
            kind: "claude_subscription",
            connectionId: "10000000-0000-4000-8000-000000000003",
          },
          { ...openPolicy, allowedWorkspaces: ["workspace-a"], allowPersonalWorkspaces: false },
        );
      expect(lastNavigation?.search.account).toBe(
        "org:claude:10000000-0000-4000-8000-000000000003",
      );
    } finally {
      await cleanup(view);
    }
  },
);

beforeAll(() => undefined);

beforeEach(async () => {
  // Account lists are retained per client between mounts; every test starts cold.
  const { clearSharedQueries } = await import("@opengeni/react/app/lib/shared-query");
  clearSharedQueries(client);
  organizationAdmin = false;
  organizationList = false;
  organizationWorkspaces = [];
  personalWorkspace = false;
  workspaceSettingsAdmin = undefined;
  workspaceAdministrator = undefined;
  for (const fn of Object.values(client)) fn.mockClear();
  accounts = {
    accounts: [codexAccount({ weekly: cachedWindow })],
    activeAccountId: "acct-1",
    source,
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: "acct-1" },
  };
  client.listCodexAccounts.mockImplementation(async () => accounts);
  client.codexOverview.mockImplementation(async () => overviewFor("acct-1", 75));
  client.listSuperGrokAccounts.mockImplementation(async () => ({
    accounts: [],
    activeAccountId: null,
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
  }));
  client.listOrganizationSuperGrokAccounts.mockImplementation(async () => ({
    accounts: [],
    activeAccountId: null,
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
  }));
  client.requestJson.mockImplementation(async () => ({}));
  client.listConnections.mockImplementation(async () => []);
  client.listClaudeSubscriptionAccounts.mockImplementation(async () => ({
    accounts: [],
    activeAccountId: null,
    source: "workspace",
    settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: null },
  }));
  context.clientConfig.claudeSubscriptionEnabled = false;
});

const ACCOUNTS_SECTION = "Subscriptions, API keys and credits that run models in";

/** Every provider Connect provider lists, in its order, wherever it is opened. */
const ALL_CONNECT_CHOICES = [
  "Codex",
  "Claude subscription",
  "SuperGrok",
  "Azure OpenAI",
  "OpenAI API",
  "Anthropic API",
  "OpenRouter",
  "Vercel AI Gateway",
  "Opper",
  "Google Vertex AI",
  "Custom endpoint",
];

/** The deployment-flagged "Claude Code (API key)" row, when the flag is on. */
const CLAUDE_CODE_API_CHOICE = "Claude Code (API key)";

function connectChoiceRows(container: HTMLElement): HTMLElement[] {
  return [
    ...container.querySelectorAll<HTMLElement>('[aria-label="Providers"] [data-slot=list-row]'),
  ];
}

/** The providers Connect provider lists, by name. */
function connectChoiceTitles(container: HTMLElement): string[] {
  return connectChoiceRows(container).map(
    (row) =>
      [...ALL_CONNECT_CHOICES, CLAUDE_CODE_API_CHOICE].find((title) =>
        row.textContent?.startsWith(title),
      ) ?? "?",
  );
}

/** "Name:reason" for each provider listed but not connectable here. */
function unavailableChoices(container: HTMLElement): string[] {
  return connectChoiceRows(container)
    .filter((row) => !row.querySelector("[data-row-action]"))
    .map((row) => {
      const title = ALL_CONNECT_CHOICES.find((name) => row.textContent?.startsWith(name)) ?? "?";
      const reason = /Only admins can add API keys|Not enabled on this server/.exec(
        row.textContent ?? "",
      )?.[0];
      return `${title}:${reason ?? "?"}`;
    });
}

let organizationAdmin = false;

/** An organization owner or admin whose organization shares no Codex accounts yet. */
function asOrganizationAdmin(): void {
  organizationAdmin = true;
  client.requestJson.mockImplementation(async (method: string, path: string) =>
    method === "GET" && path === "/v1/organizations/organization-a/codex/accounts"
      ? {
          accounts: [],
          activeAccountId: null,
          settings: {
            rotationEnabled: false,
            rotationStrategy: "sharded",
            activeCredentialId: null,
          },
        }
      : {},
  );
}
let personalWorkspace = false;
let organizationWorkspaces: ModelsWorkspace[] = [];

let organizationList = false;
/** Whether the person administers this workspace; defaults to `canManage`. */
let workspaceSettingsAdmin: boolean | undefined;
/** Whether the person holds `workspace:admin`; defaults to `workspaceSettingsAdmin`. */
let workspaceAdministrator: boolean | undefined;

function Harness({ canManage, organizationId }: { canManage: boolean; organizationId?: string }) {
  useConsoleSharedQueries(client);
  const [search, setSearch] = useState<{ account?: string; view?: ModelsView; workspace?: string }>(
    organizationList ? {} : { workspace: "workspace-a" },
  );
  // Tests open pages of this workspace's model page unless they start on the organization's list.
  navigateTo = (next) =>
    setSearch(
      organizationList || "workspace" in next ? next : { ...next, workspace: "workspace-a" },
    );
  return (
    <WorkspaceModelsPage
      anchorWorkspaceId="workspace-a"
      workspacePage={Boolean(search.workspace)}
      workspaces={organizationWorkspaces}
      workspaceId="workspace-a"
      workspaceName="Design preview"
      personal={personalWorkspace}
      organizationId={organizationId ?? (organizationAdmin ? "organization-a" : undefined)}
      organizationName="Acme"
      canManageSettings={workspaceSettingsAdmin ?? canManage}
      canAdministerWorkspace={workspaceAdministrator ?? workspaceSettingsAdmin ?? canManage}
      canManageConnections={canManage}
      canManageOrganizationModels={organizationAdmin}
      account={search.account}
      view={search.view}
      onConnectionChange={() => undefined}
    />
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(
  canManage = true,
  organizationId?: string,
): Promise<{ container: HTMLElement; root: Root }> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(<Harness canManage={canManage} organizationId={organizationId} />),
  );
  await flush();
  await flush();
  return { container, root };
}

async function cleanup({ container, root }: { container: HTMLElement; root: Root }) {
  await act(async () => root.unmount());
  container.remove();
}

/** Opens "Models for" and returns its options, or picks the one with this label. */
async function pickScope(container: HTMLElement, label?: string): Promise<HTMLElement[]> {
  const picker = container.querySelector<HTMLButtonElement>("[role=combobox]")!;
  await act(async () => picker.click());
  // The menu opens in a popover a moment after the click.
  let options: HTMLElement[] = [];
  for (let tries = 0; tries < 50 && options.length === 0; tries += 1) {
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
    options = [...container.ownerDocument.querySelectorAll<HTMLElement>("[role=option]")];
  }
  if (label) {
    const option = options.find((candidate) => candidate.textContent?.includes(label));
    await act(async () => option!.click());
  }
  return options;
}

/** Types into a controlled input the way React reads it. */
async function typeIntoField(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
    const props = (
      input as unknown as Record<
        string,
        { onChange?: (event: { target: HTMLInputElement }) => void }
      >
    )[reactPropsKey ?? ""];
    props?.onChange?.({ target: input });
  });
}

function button(container: HTMLElement, text: string | RegExp): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    typeof text === "string"
      ? candidate.textContent?.trim() === text || candidate.getAttribute("aria-label") === text
      : text.test(candidate.textContent ?? ""),
  );
}

function rowsNamed(container: HTMLElement, name: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].filter((row) =>
    row.textContent?.includes(name),
  );
}

describe("Personal Cursor accounts", () => {
  const person = {
    mode: "managed",
    subjectId: "user:member",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId: "workspace-a",
        subjectId: "user:member",
        principalKind: "human_session",
        permissions: ["connections:write"],
      },
    ],
  };
  const list = (rows: CursorAccount[]) =>
    ({ ...antigravityAccounts([]), accounts: rows }) as unknown as CursorAccountsResponse;

  test("stays hidden until the deployment offers it", async () => {
    context.accessContext = person;
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      expect(client.getClientConfig).toHaveBeenCalled();
      expect(view.container.textContent).not.toContain("Cursor");
      expect(client.listCursorAccounts).not.toHaveBeenCalled();
    } finally {
      context.accessContext = null;
      await cleanup(view);
    }
  });

  test("is offered to someone the deployment lists, which only their own config read says", async () => {
    context.accessContext = person;
    client.getClientConfig.mockImplementation(async ({ workspaceId }) =>
      workspaceId === "workspace-a" ? { cursorSubscriptionEnabled: true } : {},
    );
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      expect(view.container.textContent).toContain("Cursor");
      await act(async () => navigateTo({ view: "connect:cursor" }));
      await flush();
      expect(button(view.container, "Sign in with Cursor")).toBeTruthy();
    } finally {
      client.getClientConfig.mockImplementation(async () => ({}));
      context.accessContext = null;
      await cleanup(view);
    }
  });

  test("doesn't say nothing is connected while it still asks whether Cursor is offered", async () => {
    context.accessContext = person;
    const before = accounts;
    accounts = { ...accounts, accounts: [], activeAccountId: null };
    const read = Promise.withResolvers<{ cursorSubscriptionEnabled?: boolean }>();
    client.getClientConfig.mockImplementation(() => read.promise);
    const view = await render();
    try {
      await flush();
      expect(view.container.textContent).not.toContain("No model providers connected");
      await act(async () => read.resolve({}));
      await flush();
      expect(view.container.textContent).toContain("No model providers connected");
    } finally {
      accounts = before;
      client.getClientConfig.mockImplementation(async () => ({}));
      context.accessContext = null;
      await cleanup(view);
    }
  });

  test("lists each account with its limit; an ended sign-in asks for a new one and nothing else", async () => {
    context.accessContext = person;
    context.clientConfig.cursorSubscriptionEnabled = true;
    client.listCursorAccounts.mockResolvedValue(
      list([
        cursorAccount({
          usage: {
            status: "exhausted",
            exhaustedUntil: new Date(Date.now() + 3_600_000).toISOString(),
            windows: [],
          } as unknown as CursorAccount["usage"],
        }),
        cursorAccount({
          id: "cursor-2",
          email: "second@example.test",
          status: "needs_relogin",
        }),
      ]),
    );
    const view = await render();
    try {
      expect(rowsNamed(view.container, "first@example.test")[0]!.textContent).toContain(
        "Limit reached until",
      );
      const ended = rowsNamed(view.container, "second@example.test")[0]!;
      expect(ended.textContent).toContain("Sign in again");
      await act(async () => ended.querySelector<HTMLElement>("[data-row-action]")!.click());
      expect(view.container.textContent).toContain("Composer 2.5");
      expect(view.container.textContent).not.toContain("No limit reached");
      await act(async () => button(view.container, "Sign in again")!.click());
      expect(view.container.textContent).toContain("same Cursor account (second@example.test)");
    } finally {
      client.listCursorAccounts.mockImplementation(async () => list([]));
      context.accessContext = null;
      delete context.clientConfig.cursorSubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("many accounts fold under one heading; one that needs you stays in view", async () => {
    context.accessContext = person;
    context.clientConfig.cursorSubscriptionEnabled = true;
    client.listCursorAccounts.mockResolvedValue(
      list(
        Array.from({ length: 6 }, (_, index) =>
          cursorAccount({
            id: `cursor-${index}`,
            email: `account${index}@example.test`,
            ...(index === 3 ? { status: "needs_relogin" } : {}),
          }),
        ),
      ),
    );
    const view = await render();
    try {
      expect(view.container.textContent).toContain("6 accounts · 5 on · 1 needs reconnecting");
      expect(rowsNamed(view.container, "account3@example.test")).toHaveLength(1);
      expect(rowsNamed(view.container, "account0@example.test")).toHaveLength(0);
      const show = [...view.container.querySelectorAll("button")].find(
        (each) => each.textContent === "Show 5 accounts",
      )!;
      await act(async () => show.click());
      expect(rowsNamed(view.container, "account0@example.test")).toHaveLength(1);
    } finally {
      client.listCursorAccounts.mockImplementation(async () => list([]));
      context.accessContext = null;
      delete context.clientConfig.cursorSubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("a spent allowance is said on its models, and on the account once every model is out", async () => {
    context.accessContext = person;
    context.clientConfig.cursorSubscriptionEnabled = true;
    const limitedUntil = new Date(Date.now() + 3_600_000).toISOString();
    const opus = { id: "cursor/claude-opus-5-6", label: "Claude Opus 5.6", limitedUntil };
    client.listCursorAccounts.mockResolvedValue(
      list([
        cursorAccount({ models: [opus, { id: "cursor/composer-2.5", label: "Composer 2.5" }] }),
        cursorAccount({ id: "cursor-2", email: "second@example.test", models: [opus] }),
      ]),
    );
    const view = await render();
    try {
      const first = rowsNamed(view.container, "first@example.test")[0]!;
      expect(first.textContent).not.toContain("Limit reached");
      expect(rowsNamed(view.container, "second@example.test")[0]!.textContent).toContain(
        "Limit reached until",
      );
      await act(async () => first.querySelector<HTMLElement>("[data-row-action]")!.click());
      expect(view.container.textContent!.split("Limit reached until")).toHaveLength(2);
    } finally {
      client.listCursorAccounts.mockImplementation(async () => list([]));
      context.accessContext = null;
      delete context.clientConfig.cursorSubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("signing in opens Cursor's page and says so when it was the wrong account", async () => {
    const originalOpen = window.open;
    const opened: string[] = [];
    window.open = (() => ({
      opener: {},
      closed: false,
      location: { replace: (next: string) => opened.push(next) },
      close() {},
    })) as unknown as typeof window.open;
    context.accessContext = person;
    context.clientConfig.cursorSubscriptionEnabled = true;
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect:cursor" }));
      await act(async () => button(view.container, "Sign in with Cursor")!.click());
      await flush();
      expect(client.cursorConnectStart).toHaveBeenCalledWith("workspace-a", undefined);
      expect(opened).toContain("https://cursor.example.test/login");
      expect(view.container.textContent).toContain("Waiting for you to approve in Cursor");
      await act(async () => await Bun.sleep(2_200));
      expect(client.cursorConnectPoll).toHaveBeenCalledWith("workspace-a", "connect-token");
      expect(view.container.textContent).toContain("You signed in with a different Cursor account");
      expect(button(view.container, "Sign in with Cursor")!.disabled).toBe(false);
    } finally {
      window.open = originalOpen;
      context.accessContext = null;
      delete context.clientConfig.cursorSubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("a redraw while the finished sign-in is being fetched doesn't lose it", async () => {
    const originalOpen = window.open;
    window.open = (() => ({
      opener: {},
      closed: false,
      location: { replace() {} },
      close() {},
    })) as unknown as typeof window.open;
    context.accessContext = person;
    context.clientConfig.cursorSubscriptionEnabled = true;
    client.cursorConnectPoll.mockClear();
    // Like the service: the finished sign-in is handed out once, then it is gone.
    const finished = Promise.withResolvers<{ outcome: "other_account" }>();
    client.cursorConnectPoll.mockImplementation((async () => ({ outcome: "failed" })) as never);
    client.cursorConnectPoll.mockImplementationOnce((() => finished.promise) as never);
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect:cursor" }));
      await act(async () => button(view.container, "Sign in with Cursor")!.click());
      await act(async () => await Bun.sleep(2_200));
      expect(client.cursorConnectPoll).toHaveBeenCalledTimes(1);
      await act(async () => navigateTo({ view: "connect:cursor" }));
      finished.resolve({ outcome: "connected", accountId: "cursor-1" } as never);
      await act(async () => await Bun.sleep(2_200));
      expect(client.cursorConnectPoll).toHaveBeenCalledTimes(1);
      expect(view.container.textContent).not.toContain("The sign-in didn't finish");
      expect(lastNavigation?.search.account).toBe("cursor:cursor-1");
    } finally {
      client.cursorConnectPoll.mockImplementation(async () => ({ outcome: "other_account" }));
      window.open = originalOpen;
      context.accessContext = null;
      delete context.clientConfig.cursorSubscriptionEnabled;
      await cleanup(view);
    }
  }, 15_000);
});

describe("Personal Google Antigravity", () => {
  const person = {
    mode: "managed",
    subjectId: "user:member",
    accountGrants: [],
    workspaceGrants: [
      {
        workspaceId: "workspace-a",
        subjectId: "user:member",
        principalKind: "human_session",
        permissions: ["connections:write"],
      },
    ],
  };

  test.each([false, true])(
    "no discovery or sign-in without both a flag and a person (enabled: %s)",
    async (enabled) => {
      context.accessContext = enabled ? null : person;
      context.clientConfig.antigravitySubscriptionEnabled = enabled;
      const view = await render();
      try {
        await act(async () => navigateTo({ view: "connect" }));
        expect(view.container.textContent).not.toContain("Google Antigravity");
        await act(async () => navigateTo({ view: "connect:antigravity" }));
        expect(button(view.container, "Sign in with Google")).toBeUndefined();
        expect(client.listAntigravityAccounts).not.toHaveBeenCalled();
      } finally {
        context.accessContext = null;
        delete context.clientConfig.antigravitySubscriptionEnabled;
        await cleanup(view);
      }
    },
  );

  test("an expired personal session gives recovery advice rather than an empty list", async () => {
    context.accessContext = person;
    context.clientConfig.antigravitySubscriptionEnabled = true;
    client.listAntigravityAccounts.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), { status: 401 }),
    );
    const view = await render();
    try {
      expect(view.container.textContent).toContain("Your session ended. Sign in again");
      await act(async () => button(view.container, "Try again")!.click());
      await flush();
      expect(view.container.textContent).not.toContain("Your session ended.");
      expect(client.listAntigravityAccounts).toHaveBeenCalledTimes(2);
    } finally {
      context.accessContext = null;
      delete context.clientConfig.antigravitySubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("an admin connects only for themselves, retries a failed start and pastes Google's code", async () => {
    const originalOpen = window.open;
    context.accessContext = person;
    context.clientConfig.antigravitySubscriptionEnabled = true;
    asOrganizationAdmin();
    organizationList = true;
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect" }));
      const row = connectChoiceRows(view.container).find((item) =>
        item.textContent?.includes("Google Antigravity"),
      )!;
      expect(row.textContent).toContain("Only you");
      await act(async () => row.querySelector<HTMLElement>("[data-row-action]")!.click());
      expect(lastNavigation?.search.view).toBe("connect:antigravity");
      expect(view.container.textContent).toContain("Only you");
      // Only the sign-in code field, and it waits until Google's page has been opened.
      const fields = view.container.querySelectorAll<HTMLInputElement>(
        "input,select,[role=combobox]",
      );
      expect(fields).toHaveLength(1);
      expect(fields[0]!.disabled).toBe(true);
      client.antigravityConnectStart.mockRejectedValueOnce(new Error("Sign-in unavailable"));
      const opened: string[] = [];
      window.open = ((url: string) => {
        opened.push(url);
        return {
          opener: {},
          closed: false,
          location: { replace: (next: string) => opened.push(next) },
          close() {},
        };
      }) as unknown as typeof window.open;
      await act(async () => button(view.container, "Sign in with Google")!.click());
      await flush();
      expect(view.container.textContent).toContain("Couldn't start Google sign-in");
      await act(async () => button(view.container, "Sign in with Google")!.click());
      await flush();
      expect(client.antigravityConnectStart).toHaveBeenCalledWith("workspace-a", undefined);
      // Google's page opens in its own window and shows a code to paste back.
      expect(opened).toContain("https://accounts.example.test/consent");
      const code = view.container.querySelector<HTMLInputElement>(
        "input[aria-label='Google sign-in code']",
      )!;
      expect(code.disabled).toBe(false);
      expect(button(view.container, "Complete sign-in")!.disabled).toBe(true);
      await typeIntoField(code, "fixture-code");
      await act(async () => button(view.container, "Complete sign-in")!.click());
      await flush();
      expect(client.antigravityConnectComplete).toHaveBeenCalledWith("workspace-a", {
        connectToken: "connect-token",
        code: "fixture-code",
      });
    } finally {
      window.open = originalOpen;
      context.accessContext = null;
      delete context.clientConfig.antigravitySubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("reconnect binds the account; disconnect requires confirmation", async () => {
    const originalOpen = window.open;
    context.accessContext = person;
    context.clientConfig.antigravitySubscriptionEnabled = true;
    client.listAntigravityAccounts.mockResolvedValueOnce(
      antigravityAccounts([
        antigravityAccount({
          id: "google-1",
          email: "personal@example.test",
          status: "needs_relogin",
        }),
      ]),
    );
    const view = await render();
    try {
      expect(view.container.textContent).not.toContain("shared@example.test");
      const row = rowsNamed(view.container, "personal@example.test")[0]!;
      await act(async () => row.querySelector<HTMLElement>("[data-row-action]")!.click());
      expect(view.container.textContent).toContain("Only you");
      expect(view.container.textContent).toContain("Google AI Pro");
      expect(view.container.textContent).toContain("Your Gemini limits show here");
      await act(async () => button(view.container, "Sign in again")!.click());
      expect(view.container.textContent).toContain("same Google account");
      window.open = (() => ({
        opener: {},
        closed: false,
        location: { replace() {} },
        close() {},
      })) as unknown as typeof window.open;
      await act(async () => button(view.container, "Sign in with Google")!.click());
      await flush();
      expect(client.antigravityConnectStart).toHaveBeenCalledWith("workspace-a", "google-1");
      await act(async () => button(view.container, "Cancel")!.click());
      await act(async () => button(view.container, /Disconnect/)!.click());
      expect(client.disconnectAntigravityAccount).not.toHaveBeenCalled();
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>("[data-confirm]")!.click(),
      );
      await flush();
      expect(client.disconnectAntigravityAccount).toHaveBeenCalledWith("workspace-a", "google-1");
      expect(client.listAntigravityAccounts.mock.calls.length).toBeGreaterThan(1);
      expect(view.container.textContent).not.toContain("personal@example.test");
    } finally {
      window.open = originalOpen;
      context.accessContext = null;
      delete context.clientConfig.antigravitySubscriptionEnabled;
      await cleanup(view);
    }
  });

  test("the account page shows Google's spent week, and a hold with no reset as one limit line", async () => {
    context.accessContext = person;
    context.clientConfig.antigravitySubscriptionEnabled = true;
    const weekReset = new Date(Date.now() + 12 * 3_600_000).toISOString();
    const hold = new Date(Date.now() + 40 * 60_000).toISOString();
    const usage = (
      windows: NonNullable<AntigravityAccount["usage"]>["windows"],
      exhaustedUntil: string,
    ): AntigravityAccount["usage"] => ({
      observedAt: new Date(Date.now() - 17 * 3_600_000).toISOString(),
      source: "refusal",
      windows,
      exhaustedUntil,
      exhaustedKind: "quota",
    });
    client.listAntigravityAccounts.mockResolvedValueOnce(
      antigravityAccounts([
        antigravityAccount({
          id: "google-1",
          email: "week@example.test",
          usage: usage(
            [{ id: "seven_day", usedPercent: 100, resetsAt: weekReset, status: "exhausted" }],
            weekReset,
          ),
        }),
        antigravityAccount({
          id: "google-2",
          email: "held@example.test",
          usage: usage([], hold),
        }),
      ]),
    );
    const view = await render();
    try {
      const held = rowsNamed(view.container, "held@example.test")[0]!;
      expect(held.textContent).toContain("Limit reached until");
      const week = rowsNamed(view.container, "week@example.test")[0]!;
      await act(async () => week.querySelector<HTMLElement>("[data-row-action]")!.click());
      const page = view.container.textContent!;
      expect(page).toContain("Week");
      expect(page).toContain("Limit reached");
      expect(page).not.toContain("Limit reached until");
      expect(page).not.toContain("Exhausted without reset");
      expect(page).not.toContain("Reset passed");
    } finally {
      context.accessContext = null;
      delete context.clientConfig.antigravitySubscriptionEnabled;
      await cleanup(view);
    }
  });
});

test("a workspace lists its accounts in use first and folds the ones turned off away", async () => {
  accounts = {
    ...accounts,
    accounts: Array.from({ length: 6 }, (_, index) =>
      codexAccount({
        id: `acct-${index}`,
        label: `Plan ${index}`,
        // Turned off accounts come first from the server; they still list last.
        allocatorEnabled: index >= 3,
      }),
    ),
  };
  const view = await render();
  try {
    expect(rowsNamed(view.container, "Plan 4")).toHaveLength(1);
    expect(rowsNamed(view.container, "Plan 0")).toHaveLength(0);
    const show = button(view.container, "Show 3 turned off")!;
    expect(show.getAttribute("aria-expanded")).toBe("false");
    await act(async () => show.click());
    const names = [...view.container.querySelectorAll("[data-slot=list-row]")]
      .map((row) => row.textContent?.match(/Plan \d/)?.[0])
      .filter(Boolean);
    expect(names).toEqual(["Plan 3", "Plan 4", "Plan 5", "Plan 0", "Plan 1", "Plan 2"]);
  } finally {
    await cleanup(view);
  }
});

test("workspace Models exposes a reloadable compaction page to admins and readers", async () => {
  for (const canManage of [true, false]) {
    const view = await render(canManage);
    try {
      const open = button(view.container, /Context & compaction/);
      expect(open).toBeDefined();
      await act(async () => open!.click());
      await flush();
      expect(lastNavigation?.search.view).toBe("compaction");
      expect(view.container.textContent).toContain(
        "Connect a subscription or API key to set limits for its models.",
      );
    } finally {
      await cleanup(view);
    }
  }
});

/** A connect step's back link and title keep room above them (not flush with the column top). */
function expectConnectStepSpacing(container: HTMLElement) {
  const frame = container.querySelector("form")!.parentElement!;
  expect(frame.className).toContain("[&>form>header]:pt-4");
  expect(frame.className).not.toContain("[&>form>header]:pt-0");
}

describe("Codex rows", () => {
  for (const saved of [true, false]) {
    test(`an account whose live check failed reads like its page: saved reading ${saved}`, async () => {
      const overview = overviewFor("acct-1", saved ? 75 : null);
      const usage = overview.accounts["acct-1"]!.usage;
      overview.accounts["acct-1"]!.usage = {
        ...usage,
        source: saved ? "cache" : "none",
        error: "unavailable",
      };
      client.codexOverview.mockImplementation(async () => overview);
      const view = await render();
      try {
        expect(view.container.textContent).toContain(saved ? "75% left" : "Usage unavailable");
        expect(view.container.textContent).not.toContain("No usage yet");
      } finally {
        await cleanup(view);
      }
    });
  }

  test("a saved reading shows its age; a fresh one doesn't", async () => {
    for (const hoursAgo of [16, 0]) {
      const fetchedAt = new Date(Date.now() - hoursAgo * 60 * 60_000).toISOString();
      const overview = overviewFor("acct-1", 75);
      const usage = overview.accounts["acct-1"]!.usage;
      overview.accounts["acct-1"]!.usage = {
        ...usage,
        source: hoursAgo ? "cache" : "provider",
        stale: hoursAgo > 0,
        fetchedAt,
        value: { ...usage.value!, fetchedAt },
      };
      client.codexOverview.mockImplementation(async () => overview);
      const view = await render();
      try {
        expect(view.container.textContent).toContain("75% left");
        const checked = view.container.querySelector('[data-slot="subscription-usage-checked"]');
        if (hoursAgo) expect(checked?.textContent).toMatch(/^Checked .*16/);
        else expect(checked).toBeNull();
      } finally {
        await cleanup(view);
      }
    }
  });

  test("an account Opengeni saw used never reads as unused", async () => {
    client.listCodexAccounts.mockImplementation(async () => ({
      ...accounts,
      accounts: [
        codexAccount({ usageCheckedAt: new Date(Date.now() - 60 * 60_000).toISOString() }),
      ],
    }));
    client.codexOverview.mockImplementation(async () => overviewFor("acct-1", null));
    const view = await render();
    try {
      expect(view.container.textContent).toContain("No recent reading");
      expect(view.container.textContent).not.toContain("No usage yet");
    } finally {
      await cleanup(view);
    }
  });

  for (const outcome of ["weekly", "empty", "error"] as const) {
    test(`waits for the live overview without flashing cached limits: ${outcome}`, async () => {
      let resolve!: (value: CodexOverviewResponse) => void;
      let reject!: (error: Error) => void;
      client.codexOverview.mockImplementation(
        () =>
          new Promise<CodexOverviewResponse>((yes, no) => {
            resolve = yes;
            reject = no;
          }),
      );
      const view = await render();
      try {
        expect(view.container.textContent).toContain("Team plan");
        expect(view.container.textContent).not.toContain("10% left");
        await act(async () => {
          if (outcome === "error") reject(new Error("Provider unavailable"));
          else resolve(overviewFor("acct-1", outcome === "empty" ? null : 75));
        });
        await flush();
        expect(view.container.textContent).not.toContain("10% left");
        if (outcome === "weekly") expect(view.container.textContent).toContain("75% left");
        else
          expect(view.container.textContent).toContain(
            outcome === "error" ? "Usage unavailable" : "No usage yet",
          );
      } finally {
        await cleanup(view);
      }
    });
  }

  test("a failed read is not an empty list, and Try again reloads", async () => {
    let failed = true;
    client.listCodexAccounts.mockImplementation(async () => {
      if (failed) throw new Error("Connection request failed");
      return { ...accounts, accounts: [], source: { ...source, organizationAvailable: false } };
    });
    const view = await render();
    try {
      expect(view.container.textContent).toContain("Couldn't load Codex accounts.");
      expect(view.container.textContent).not.toContain("No model providers connected");
      failed = false;
      await act(async () => button(view.container, "Try again")!.click());
      await flush();
      expect(client.listCodexAccounts).toHaveBeenCalledTimes(2);
      expect(view.container.textContent).not.toContain("Couldn't load Codex accounts.");
      expect(view.container.textContent).toContain("No model providers connected");
      // A workspace admin adds accounts for this workspace.
      expect(button(view.container, /Connect provider/)).toBeDefined();
    } finally {
      await cleanup(view);
    }
  });

  test("a first visit shows the saved reading at once and the live reading when it lands", async () => {
    let resolve!: (value: CodexOverviewResponse) => void;
    client.codexOverview.mockImplementation(async (_workspaceId, options) => {
      if (options?.source !== "stored") {
        return await new Promise<CodexOverviewResponse>((yes) => {
          resolve = yes;
        });
      }
      const saved = overviewFor("acct-1", 30);
      saved.accounts["acct-1"]!.usage.source = "cache";
      return saved;
    });
    const view = await render();
    try {
      // The live read is still running: the saved reading shows meanwhile.
      expect(client.codexOverview.mock.calls.some((call) => call[1]?.source === "stored")).toBe(
        true,
      );
      expect(view.container.textContent).toContain("30% left");
      await act(async () => resolve(overviewFor("acct-1", 75)));
      await flush();
      expect(view.container.textContent).toContain("75% left");
      expect(view.container.textContent).not.toContain("30% left");
    } finally {
      await cleanup(view);
    }
  });

  test("a fresh revisit renders retained accounts and live usage without reads; Refresh re-reads", async () => {
    // The console retains reads for its client (OpenGeniProvider retainReadsAcrossMounts).
    const { retainSharedQueries } = await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    const first = await render();
    try {
      expect(first.container.textContent).toContain("75% left");
    } finally {
      await cleanup(first);
    }
    expect(client.listCodexAccounts).toHaveBeenCalled();
    let resolve!: (value: CodexOverviewResponse) => void;
    client.codexOverview.mockImplementation(
      () =>
        new Promise<CodexOverviewResponse>((yes) => {
          resolve = yes;
        }),
    );
    const overviewReads = liveOverviewReads();
    const accountReads = client.listCodexAccounts.mock.calls.length;
    const second = await render();
    try {
      // Back on Models: the account and its last LIVE reading render at once
      // (never the server's cached 10% column) while this visit's read runs.
      expect(second.container.textContent).toContain("Team plan");
      expect(second.container.textContent).toContain("75% left");
      expect(second.container.textContent).not.toContain("10% left");
      expect(liveOverviewReads()).toBe(overviewReads);
      expect(client.listCodexAccounts.mock.calls.length).toBe(accountReads);
      expect(second.container.textContent).toContain("Updated just now");
      await act(async () => button(second.container, "Refresh")!.click());
      expect(liveOverviewReads()).toBe(overviewReads + 1);
      expect(client.listCodexAccounts.mock.calls.length).toBe(accountReads + 1);
      await act(async () => resolve(overviewFor("acct-1", 40)));
      await flush();
      expect(second.container.textContent).toContain("40% left");
    } finally {
      await cleanup(second);
      release();
    }
  });

  test("a reset redemption completion after unmount evicts retained inventory before revisit", async () => {
    const { useCodexSubscriptions } = await import("@/components/codex-connection");
    const { retainSharedQueries, peekSharedQuery } =
      await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    let remaining = 1;
    client.codexOverview.mockImplementation(async () => {
      const value = overviewFor("acct-1", remaining ? 0 : 100);
      value.accounts["acct-1"]!.resetCredits.availableCount = remaining;
      return value;
    });
    let afterRedemption!: () => Promise<void>;
    function Reader() {
      const codex = useCodexSubscriptions({
        client: client as never,
        workspaceId: "workspace-a",
        canManage: true,
      });
      afterRedemption = codex.refreshUsage;
      return <span>{codex.overviewMap["acct-1"]?.resetCredits.availableCount ?? "loading"}</span>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Reader />));
      await flush();
      expect(container.textContent).toBe("1");
      await act(async () => root.render(null));
      // The provider's redemption settles only after the account page was left.
      remaining = 0;
      await act(async () => afterRedemption());
      expect(
        peekSharedQuery(client, ["model-settings", "codex-overview", "workspace-a"]),
      ).toBeNull();
      await act(async () => root.render(<Reader />));
      await flush();
      expect(container.textContent).toBe("0");
      expect(liveOverviewReads()).toBe(2);
    } finally {
      await act(async () => root.unmount());
      release();
    }
  });

  test("an explicit live refresh failure says Usage unavailable, not the older reading", async () => {
    const { retainSharedQueries } = await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    const first = await render();
    try {
      expect(first.container.textContent).toContain("75% left");
    } finally {
      await cleanup(first);
    }
    let reject!: (error: Error) => void;
    client.codexOverview.mockImplementation(
      () =>
        new Promise<CodexOverviewResponse>((_yes, no) => {
          reject = no;
        }),
    );
    const second = await render();
    try {
      // While this visit's read runs, the last live reading stands in.
      expect(second.container.textContent).toContain("75% left");
      await act(async () => button(second.container, "Refresh")!.click());
      await act(async () => reject(new Error("Provider unavailable")));
      await flush();
      // The read failed: the row no longer presents the old reading as current.
      expect(second.container.textContent).toContain("Usage unavailable");
      expect(second.container.textContent).not.toContain("75% left");
      expect(second.container.textContent).not.toContain("10% left");
    } finally {
      await cleanup(second);
      release();
    }
  });

  test("an account change elsewhere is never shown stale on the next visit", async () => {
    const { invalidateSharedQueries, peekSharedQuery, retainSharedQueries } =
      await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    const first = await render();
    await cleanup(first);
    const reads = client.listCodexAccounts.mock.calls.length;
    // e.g. the session switcher pinned another account for this workspace.
    await invalidateSharedQueries(client, ["codex-accounts", "workspace-a"]);
    expect(peekSharedQuery(client, ["codex-accounts", "workspace-a"])).toBeNull();
    const second = await render();
    try {
      // Only the invalidated account list is cold; the live overview is still fresh.
      expect(client.listCodexAccounts.mock.calls.length).toBe(reads + 1);
    } finally {
      await cleanup(second);
      release();
    }
  });

  test("a retained live overview older than five minutes revalidates on revisit", async () => {
    const { retainSharedQueries } = await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    const first = await render();
    await cleanup(first);
    const reads = liveOverviewReads();
    const originalNow = Date.now;
    const later = originalNow() + 5 * 60_000 + 1;
    Date.now = () => later;
    let second: Awaited<ReturnType<typeof render>> | undefined;
    try {
      second = await render();
      expect(liveOverviewReads()).toBe(reads + 1);
      expect(second.container.textContent).toContain("75% left");
    } finally {
      Date.now = originalNow;
      if (second) await cleanup(second);
      release();
    }
  });

  test("hides SuperGrok when the deployment has it turned off", async () => {
    const { OpenGeniApiError } = await import("@opengeni/sdk/browser");
    client.listSuperGrokAccounts.mockImplementation(async () => {
      throw new OpenGeniApiError(
        404,
        JSON.stringify({ error: "SuperGrok subscriptions are not enabled" }),
      );
    });
    const view = await render();
    try {
      expect(view.container.textContent).not.toContain("SuperGrok");
      expect(view.container.textContent).not.toContain("not enabled");
    } finally {
      await cleanup(view);
    }
  });

  test("a SuperGrok read failure shows an error with Try again", async () => {
    client.listSuperGrokAccounts.mockImplementation(async () => {
      throw new Error("xAI unavailable");
    });
    const view = await render();
    try {
      expect(view.container.textContent).toContain("Couldn't load SuperGrok accounts.");
    } finally {
      await cleanup(view);
    }
  });
});

describe("Models list", () => {
  test("the Voice section says voice models are only used in voice chat", async () => {
    const voiceDescription = (container: HTMLElement) =>
      [...container.querySelectorAll("h2")].find((h) => h.textContent === "Voice")?.parentElement
        ?.parentElement?.textContent ?? "";
    const shared = await render();
    try {
      expect(voiceDescription(shared.container)).toContain(
        "Voice models are only used in voice chat. Choose how each one sounds and listens",
      );
    } finally {
      await cleanup(shared);
    }
    personalWorkspace = true;
    const personal = await render();
    try {
      expect(voiceDescription(personal.container)).toContain(
        "Voice models are only used in voice chat.",
      );
    } finally {
      await cleanup(personal);
    }
  });

  test("no summary line under the title: the Default model row says who pays, first", async () => {
    const view = await render();
    try {
      expect(view.container.querySelector('[data-testid="models-default-line"]')).toBeNull();
      expect(view.container.textContent).not.toContain("New chats here start with");
      const row = view.container.querySelector('[data-testid="default-model-row"]');
      expect(row?.textContent).toContain("paid by this workspace's Codex subscription");
      // Accounts come first, as on the organization's page, then Defaults.
      const headings = [...view.container.querySelectorAll("h2")].map((h) => h.textContent);
      expect(headings.indexOf("Model providers")).toBeGreaterThan(-1);
      expect(headings.indexOf("Model providers")).toBeLessThan(headings.indexOf("New chats"));
      // The picker's header says this is one workspace, not the defaults.
      expect(view.container.querySelector("[role=combobox]")?.textContent).toContain(
        "Design preview",
      );
      expect(view.container.textContent).toContain(
        "Changes here apply only to Design preview. Anything not changed comes from the defaults.",
      );
    } finally {
      await cleanup(view);
    }
  });

  test("one flat Accounts list: no provider group headers, no unconnected providers", async () => {
    // Picked automatically, the server lists the organization's accounts beside this workspace's.
    accounts = {
      ...accounts,
      accounts: [
        ...accounts.accounts,
        codexAccount({ id: "org-1", label: "Company plan", source: "organization" }),
      ],
    };
    const view = await render();
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("New chats");
      expect(text).toContain(ACCOUNTS_SECTION);
      // Unconnected API-key providers are choices on Connect provider, not rows.
      expect(text).not.toContain("OpenRouter");
      expect(text).not.toContain("Opper");
      expect(text).not.toContain("Vercel AI Gateway");
      expect(text).not.toContain("ChatGPT plan");
      expect(button(view.container, "More actions for Codex")).toBeUndefined();
      expect(button(view.container, "Edit")).toBeUndefined();
      // The organization's account and this workspace's, both in use.
      expect(view.container.querySelectorAll("[data-slot=list-row]")).toHaveLength(2);
      expect(text).not.toContain("Not in use");
      // Every account says who it is for. Without organization rights the
      // organization's "Available in" can't be read, so it says who shares it.
      expect(text).toContain("Design preview only");
      expect(text).toContain("Shared by Acme");
    } finally {
      await cleanup(view);
    }
  });

  test("Allowed models is a row that opens its page, with its value", async () => {
    const view = await render();
    try {
      const row = view.container.querySelector<HTMLButtonElement>(
        "[data-slot=setting-nav-row] button",
      )!;
      expect(row.textContent).toContain("Allowed models");
      expect(row.textContent).toContain("All models");
      await act(async () => row.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Allowed models");
      const everything = view.container.querySelector<HTMLButtonElement>('button[role="switch"]')!;
      expect(everything.getAttribute("aria-checked")).toBe("true");
      // Nothing to save yet: no footer.
      expect(
        view.container.querySelector("footer")?.closest("[data-slot=form-frame]")?.className,
      ).toContain("[&>form>footer]:hidden");
      await act(async () => button(view.container, "Design preview")!.click());
      await flush();
      expect(view.container.textContent).toContain(ACCOUNTS_SECTION);
    } finally {
      await cleanup(view);
    }
  });

  test("Codex chats need no portability setting: any chat can switch models", async () => {
    const view = await render();
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("Turn off Codex");
      expect(text).not.toMatch(/portable/i);
    } finally {
      await cleanup(view);
    }
  });

  test("Turn off Codex asks first", async () => {
    const view = await render();
    try {
      await act(async () => button(view.container, "Turn off Codex")!.click());
      expect(view.container.textContent).toContain("Turn off Codex in Design preview?");
      expect(client.requestJson).not.toHaveBeenCalled();
    } finally {
      await cleanup(view);
    }
  });

  test("Connect provider shows SuperGrok disabled when this server has it off", async () => {
    const { OpenGeniApiError } = await import("@opengeni/sdk/browser");
    const off = async () => {
      throw new OpenGeniApiError(
        404,
        JSON.stringify({ error: "SuperGrok subscriptions are not enabled" }),
      );
    };
    client.listSuperGrokAccounts.mockImplementation(off);
    client.listOrganizationSuperGrokAccounts.mockImplementation(off);
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      const row = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
        (candidate) => candidate.textContent?.includes("SuperGrok"),
      )!;
      expect(row.textContent).toContain("Not enabled on this server");
      expect(row.querySelector("[data-row-action]")).toBeNull();
    } finally {
      await cleanup(view);
    }
  });

  test("Connect provider lists providers as rows that open their own step", async () => {
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      const text = view.container.textContent ?? "";
      expect(text).toContain("Pay with your ChatGPT plan");
      expect(text).toContain("Pay per token through OpenRouter");
      expect(text).toContain("Pay per token through Opper");
      const codexRow = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")]
        .find((row) => row.textContent?.includes("Codex"))!
        .querySelector<HTMLElement>("[data-row-action]")!;
      await act(async () => codexRow.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
    } finally {
      await cleanup(view);
    }
  });

  test("Connect provider offers the organization's own OpenAI-compatible endpoint", async () => {
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      const row = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
        (candidate) => candidate.textContent?.startsWith("Custom endpoint"),
      )!;
      expect(row.textContent).toContain("Pay per token through any OpenAI-compatible API");
      await act(async () => row.querySelector<HTMLElement>("[data-row-action]")!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect a custom endpoint");
      const text = view.container.textContent ?? "";
      expect(text).toContain("Base URL");
      expect(text).toContain("Model ID");
    } finally {
      await cleanup(view);
    }
  });

  test("an invalid API version hidden by a Vertex AI base URL does not block Connect", async () => {
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      const row = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
        (candidate) => candidate.textContent?.startsWith("Custom endpoint"),
      )!;
      await act(async () => row.querySelector<HTMLElement>("[data-row-action]")!.click());
      await flush();
      const baseUrl = view.container.querySelector<HTMLInputElement>(
        'input[placeholder="https://api.example.com/v1"]',
      )!;
      await typeIntoField(baseUrl, "https://models.example.com/v1");
      await typeIntoField(
        view.container.querySelector<HTMLInputElement>('input[placeholder="provider/model-name"]')!,
        "acme/coder-1",
      );
      await typeIntoField(
        view.container.querySelector<HTMLInputElement>('input[aria-label="API version"]')!,
        "2024 05",
      );
      expect(button(view.container, "Connect endpoint")!.disabled).toBe(true);
      await typeIntoField(
        baseUrl,
        "https://aiplatform.googleapis.com/v1/projects/acme-models/locations/global/endpoints/openapi",
      );
      expect(view.container.querySelector('input[aria-label="API version"]')).toBeNull();
      expect(button(view.container, "Connect endpoint")!.disabled).toBe(false);
    } finally {
      await cleanup(view);
    }
  });
});

test("Claude workspace reauthentication returns Back and Cancel to its account", async () => {
  context.clientConfig.claudeSubscriptionEnabled = true;
  client.listClaudeSubscriptionAccounts.mockImplementation(async () => ({
    accounts: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        scope: "workspace",
        subject: "fixture-account",
        email: "claude@example.test",
        label: "Claude subscription",
        plan: "claude_max",
        status: "needs_relogin",
        active: true,
        allocatorEnabled: true,
        allocatorVersion: 1,
        version: 1,
        expiresAt: null,
        lastRefreshAt: null,
        lastError: "Sign in to Claude again.",
      },
    ],
    activeAccountId: "11111111-1111-4111-8111-111111111111",
    source: "workspace",
    settings: {
      rotationEnabled: true,
      rotationStrategy: "sharded",
      activeCredentialId: "11111111-1111-4111-8111-111111111111",
    },
  }));
  const view = await render();
  try {
    await act(async () => navigateTo({ account: "gateway:claude_subscription" }));
    await flush();
    for (const label of ["Claude subscription", "Cancel"]) {
      await act(async () => button(view.container, "Sign in again")!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Reconnect Claude subscription");
      await act(async () => button(view.container, label)!.click());
      await flush();
      expect(lastNavigation?.search.account).toBe("claude:11111111-1111-4111-8111-111111111111");
      expect(view.container.querySelector("h1")?.textContent).toBe("Claude subscription");
    }
  } finally {
    await cleanup(view);
  }
});

describe("Codex pool controls", () => {
  test("Pick maps to rotationEnabled and only shows with two accounts", async () => {
    let view = await render();
    try {
      expect(view.container.textContent).not.toContain("Spread work");
    } finally {
      await cleanup(view);
    }
    accounts = {
      ...accounts,
      accounts: [
        codexAccount(),
        codexAccount({ id: "acct-2", label: "Backup plan", active: false }),
      ],
    };
    view = await render();
    try {
      expect(view.container.textContent).toContain("Primary");
      await act(async () => button(view.container, "Spread work")!.click());
      await flush();
      expect(client.setCodexRotationSettings).toHaveBeenCalledWith("workspace-a", {
        rotationEnabled: true,
      });
    } finally {
      await cleanup(view);
    }
  });

  test("core settings provide one rotation control instead of a second legacy provider control", async () => {
    accounts = {
      ...accounts,
      accounts: [codexAccount(), codexAccount({ id: "acct-2", label: "Backup plan" })],
    };
    const settings = await client.getWorkspaceModelAccountSettings();
    client.getWorkspaceModelAccountSettings.mockResolvedValueOnce({
      ...settings,
      values: { ...settings.values, rotation: { codex: { mode: "spread" } } },
    });
    const view = await render();
    try {
      // One Codex sharing switch in Using subscriptions, and no legacy pool control.
      const switches = [...view.container.querySelectorAll("[role='switch']")].filter((control) =>
        (control.getAttribute("aria-labelledby") ?? "")
          .split(" ")
          .some(
            (id) =>
              document.getElementById(id)?.textContent === "Spread work across Codex accounts",
          ),
      );
      expect(switches).toHaveLength(1);
      expect(
        [...view.container.querySelectorAll("button")].filter(
          (candidate) => candidate.textContent?.trim() === "Spread work",
        ),
      ).toHaveLength(0);
    } finally {
      await cleanup(view);
    }
  });
});

describe("Codex account page", () => {
  test("opens from the row, maps Enable account to the allocator, and goes back", async () => {
    const view = await render();
    try {
      const row = view.container.querySelector<HTMLElement>("[data-row-action]")!;
      await act(async () => row.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Team plan");
      const toggle = view.container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Enable Team plan"]',
      )!;
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      await act(async () => toggle.click());
      await flush();
      expect(client.setCodexAccountAllocator).toHaveBeenCalledWith("workspace-a", "acct-1", {
        enabled: false,
        expectedVersion: 3,
      });
      await act(async () => button(view.container, "Design preview")!.click());
      await flush();
      expect(view.container.textContent).toContain(ACCOUNTS_SECTION);
    } finally {
      await cleanup(view);
    }
  });

  test("⋯ holds Rename, Copy account ID and Disconnect; no aside or Technical details", async () => {
    accounts = {
      ...accounts,
      accounts: [codexAccount({ chatgptAccountId: "chatgpt-123" })],
    };
    const view = await render();
    try {
      await act(async () =>
        view.container.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      const items = [...view.container.querySelectorAll("[data-menu-item]")].map((item) =>
        item.textContent?.trim(),
      );
      expect(items).toEqual(["Rename", "Copy account ID", "Disconnect"]);
      const text = view.container.textContent ?? "";
      expect(text).toContain("ChatGPT Pro·team@example.com·Design preview only");
      expect(text).not.toContain("Technical details");
      expect(text).not.toContain("Belongs to");
      expect(text).not.toContain("Connected");
    } finally {
      await cleanup(view);
    }
  });

  test("Disconnect asks first, then disconnects and returns to the list", async () => {
    const view = await render();
    try {
      await act(async () =>
        view.container.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      await act(async () => button(view.container, /Disconnect/)!.click());
      expect(client.disconnectCodexAccount).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain("Disconnect Team plan?");
      expect(view.container.textContent).toContain(
        "Team plan stops paying for new work in Design preview.",
      );
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>("[data-confirm]")!.click(),
      );
      await flush();
      expect(client.disconnectCodexAccount).toHaveBeenCalledWith("workspace-a", "acct-1");
      expect(view.container.textContent).toContain(ACCOUNTS_SECTION);
    } finally {
      await cleanup(view);
    }
  });

  test("an organization account is read-only and never reads workspace access", async () => {
    accounts = {
      ...accounts,
      source: { ...source, effectiveSource: "organization", workspaceAvailable: false },
      accounts: [codexAccount({ source: "organization" })],
    };
    const view = await render();
    try {
      expect(view.container.textContent).toContain("Shared by Acme");
      await act(async () =>
        view.container.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain("Shared by Acme");
      expect(text).toContain("Managed by the owners and admins of Acme.");
      // No green "Connected", no "Organization" chip, no aside repeating the header.
      expect(text).not.toContain("Connected");
      expect(text).not.toContain("Belongs to");
      expect(text).not.toContain("Enable account");
      expect(view.container.querySelector('button[role="switch"]')).toBeNull();
      expect(button(view.container, /Disconnect/)).toBeUndefined();
      expect(button(view.container, /Rename/)).toBeUndefined();
      expect(client.getModelConnectionAccess).not.toHaveBeenCalled();
    } finally {
      await cleanup(view);
    }
  });

  test("D-52: another workspace's own account says who shared it, and this workspace's admins can stop using it", async () => {
    accounts = {
      ...accounts,
      source: { ...source, effectiveSource: "organization", workspaceAvailable: false },
      accounts: [codexAccount({ source: "organization", ownerWorkspaceId: "workspace-b" })],
    };
    organizationWorkspaces = [
      {
        id: "workspace-a",
        name: "Design preview",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
      {
        id: "workspace-b",
        name: "Research",
        personal: false,
        canManage: false,
        savedDefaultModel: null,
      },
    ];
    const view = await render();
    try {
      expect(rowsNamed(view.container, "Team plan")[0]!.textContent).toContain(
        "Shared by Research",
      );
      expect(view.container.textContent).not.toContain("Shared by Acme");
      await act(async () =>
        view.container.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain(
        "Shared with Design preview by Research. That workspace's admins manage it.",
      );
      expect(text).not.toContain("Managed by the owners and admins of Acme.");
      expect(button(view.container, /Disconnect/)).toBeUndefined();
      expect(button(view.container, /Rename/)).toBeUndefined();
      // Its access belongs to Research: never read from here.
      expect(client.getModelConnectionAccess).not.toHaveBeenCalled();
      await act(async () => button(view.container, /Remove from this workspace/)!.click());
      expect(client.removeModelConnectionFromWorkspace).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain("Stop using Team plan in Design preview?");
      expect(view.container.textContent).toContain(
        "Only the admins of Research or the organization can share it here again.",
      );
      await act(async () =>
        view.container.querySelector<HTMLButtonElement>("[data-confirm]")!.click(),
      );
      await flush();
      expect(client.removeModelConnectionFromWorkspace).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        kind: "codex",
        connectionId: "acct-1",
      });
      expect(view.container.textContent).toContain(ACCOUNTS_SECTION);
    } finally {
      await cleanup(view);
    }
    // Someone who can't change this workspace's settings can't remove it.
    const readOnly = await render(false);
    try {
      await act(async () =>
        readOnly.container.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      expect(readOnly.container.textContent).toContain("Shared by Research");
      expect(button(readOnly.container, /Remove from this workspace/)).toBeUndefined();
    } finally {
      await cleanup(readOnly);
    }
  });
});

describe("Connect Codex", () => {
  test("says which plan using a subscription needs, from the catalog, before signing in", async () => {
    const pro = { key: "pro", label: "Pro", monthlyPriceMicros: 20_000_000 };
    const NOTE = "Using your own subscription needs Pro ($20/month).";
    client.getWorkspaceModelCatalog.mockImplementation(
      async () => ({ models: [], ownSubscriptionPlan: pro }) as never,
    );
    asOrganizationAdmin();
    const view = await render();
    try {
      for (const step of ["connect-org:codex", "connect-org:supergrok", "connect:codex"] as const) {
        await act(async () => navigateTo({ view: step }));
        await flush();
        expect(
          [...view.container.querySelectorAll('[data-testid="own-subscription-plan-note"]')].map(
            (note) => note.textContent,
          ),
        ).toEqual([NOTE]);
      }
      // API keys pay per token: nothing about plans.
      await act(async () => navigateTo({ view: "connect-org:openrouter" }));
      await flush();
      expect(view.container.textContent).not.toContain(NOTE);
    } finally {
      client.getWorkspaceModelCatalog.mockImplementation(async () => ({ models: [] }));
      await cleanup(view);
    }
  });

  test("says nothing about plans when the organization's plan includes subscriptions", async () => {
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
      expect(view.container.querySelector('[data-testid="own-subscription-plan-note"]')).toBe(null);
    } finally {
      await cleanup(view);
    }
  });

  test("picked automatically, a new account joins the organization's without asking", async () => {
    accounts = {
      ...accounts,
      accounts: [],
      source: {
        ...source,
        mode: "automatic",
        effectiveSource: "organization",
        workspaceAvailable: false,
      },
    };
    asOrganizationAdmin();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      expect(view.container.textContent).not.toContain("Use this account for new work?");
      expect(view.container.querySelector('[role="radio"]')).toBeNull();
      await act(async () => button(view.container, "Sign in with ChatGPT")!.click());
      await flush();
      expect(client.codexConnectStart).toHaveBeenCalledWith("workspace-a");
      // Connecting never pins the source.
      expect(client.requestJson.mock.calls.filter(([method]) => method === "PATCH")).toEqual([]);
    } finally {
      await cleanup(view);
    }
  });

  test("a sign-in that finishes after leaving Settings refreshes every Codex list for the workspace", async () => {
    const { codexAccountsQueryKey } = await import("@opengeni/react/app/lib/codex-usage-query");
    const { peekSharedQuery, retainSharedQueries, sharedQueryWriter } =
      await import("@opengeni/react/app/lib/shared-query");
    const release = retainSharedQueries(client);
    const originalOpen = window.open;
    window.open = (() => null) as typeof window.open;
    client.codexConnectStart.mockImplementationOnce(async () => ({
      userCode: "ABCD-EFGH",
      verificationUri: "https://auth.example.test/device",
      state: "device-state",
      intervalSeconds: 2,
    }));
    let signedIn = false;
    client.codexConnectPoll.mockImplementation(async () =>
      signedIn ? { status: "connected", plan: "pro", accountId: "acct-2" } : { status: "pending" },
    );
    const sessionKey = codexAccountsQueryKey("workspace-a", "session-1");
    try {
      const view = await render();
      try {
        await act(async () => navigateTo({ view: "connect:codex" }));
        await flush();
        await act(async () => button(view.container, "Sign in with ChatGPT")!.click());
        await flush();
        expect(client.codexConnectStart).toHaveBeenCalledWith("workspace-a");
      } finally {
        // The person leaves Settings to finish signing in elsewhere.
        await cleanup(view);
      }
      // The session's account switcher had read its choices meanwhile.
      expect(sharedQueryWriter(client)(sessionKey, { accounts: [] })).toBe(true);
      expect(peekSharedQuery(client, codexAccountsQueryKey("workspace-a"))).not.toBeNull();
      signedIn = true;
      await act(async () => new Promise((resolve) => setTimeout(resolve, 2_300)));
      await flush();
      expect(client.codexConnectPoll).toHaveBeenCalledWith("workspace-a", "device-state");
      // Neither the session's choices nor Settings' list can come back stale.
      expect(peekSharedQuery(client, sessionKey)).toBeNull();
      expect(peekSharedQuery(client, codexAccountsQueryKey("workspace-a"))).toBeNull();
    } finally {
      window.open = originalOpen;
      client.codexConnectPoll.mockImplementation(async () => ({ status: "pending" }));
      release();
    }
  }, 10_000);
});

describe("Opengeni credits", () => {
  const noAccounts = () => {
    accounts = { ...accounts, accounts: [], activeAccountId: null };
  };
  const creditsDeployment = (permissions: string[]) => {
    context.clientConfig = { billingMode: "stripe", models: [CREDITS_MODEL] };
    context.accessContext = { accountGrants: [{ accountId: "organization-a", permissions }] };
  };

  beforeEach(() => {
    lastNavigation = null;
    context.clientConfig = { billingMode: "disabled", models: [] };
    context.accessContext = null;
    client.getBilling.mockImplementation(async () => ({
      mode: "stripe",
      balance: { balanceMicros: 12_500_000, currency: "usd" },
    }));
  });

  test("heads the pay-as-you-go group and counts as a payer, opening Billing for billing admins", async () => {
    noAccounts();
    creditsDeployment(["billing:manage"]);
    (window as unknown as { happyDOM: { setURL: (url: string) => void } }).happyDOM.setURL(
      "http://localhost/workspaces/workspace-a/settings?section=models",
    );
    const view = await render(true, "organization-a");
    const text = view.container.textContent ?? "";
    expect(text).not.toContain("No model providers connected");
    const row = button(view.container, "Opengeni credits");
    expect(row).toBeDefined();
    expect(text).toContain("Pay as you go");
    expect(text).toContain("$12.50 left");
    expect(client.getBilling).toHaveBeenCalledWith({ accountId: "organization-a" });
    await act(async () => row!.click());
    expect(lastNavigation?.to).toBe("/workspaces/$workspaceId/organization");
    expect(lastNavigation?.search.section).toBe("billing");
    expect(lastNavigation?.search.fromLabel).toBe("Design preview · Models");
    expect(lastNavigation?.search.from).toBe("/workspaces/workspace-a/settings?section=models");
    await cleanup(view);
  });

  test("subscriptions come first and credits open the pay-as-you-go group below them", async () => {
    creditsDeployment([]);
    const view = await render(false, "organization-a");
    try {
      await flush();
      const headings = [...view.container.querySelectorAll("h3")].map((h) => h.textContent);
      expect(headings).toContain("Subscriptions");
      expect(headings).toContain("Pay as you go");
      const text = view.container.textContent ?? "";
      const subscriptions = text.indexOf("Subscriptions");
      const codexRow = text.indexOf("Team plan");
      const payAsYouGo = text.lastIndexOf("Pay as you go", text.indexOf("Opengeni credits"));
      expect(subscriptions).toBeGreaterThanOrEqual(0);
      expect(codexRow).toBeGreaterThan(subscriptions);
      expect(payAsYouGo).toBeGreaterThan(codexRow);
      expect(text.indexOf("Opengeni credits")).toBeGreaterThan(payAsYouGo);
    } finally {
      await cleanup(view);
    }
  });

  test("is a plain row without the balance for people who can't read billing", async () => {
    creditsDeployment([]);
    const view = await render(false, "organization-a");
    const text = view.container.textContent ?? "";
    expect(text).toContain("Opengeni credits");
    expect(text).toContain("Pay as you go");
    expect(text).not.toContain("$12.50");
    expect(button(view.container, "Opengeni credits")).toBeUndefined();
    expect(client.getBilling).not.toHaveBeenCalled();
    await cleanup(view);
  });

  test("shows the balance to billing readers without opening Billing", async () => {
    creditsDeployment(["billing:read"]);
    const view = await render(false, "organization-a");
    expect(view.container.textContent).toContain("$12.50 left");
    expect(button(view.container, "Opengeni credits")).toBeUndefined();
    await cleanup(view);
  });

  test("is hidden on deployments without credits", async () => {
    noAccounts();
    context.clientConfig = { billingMode: "disabled", models: [CREDITS_MODEL] };
    context.accessContext = {
      accountGrants: [{ accountId: "organization-a", permissions: ["billing:manage"] }],
    };
    const view = await render(true, "organization-a");
    const text = view.container.textContent ?? "";
    expect(text).not.toContain("Opengeni credits");
    expect(client.getBilling).not.toHaveBeenCalled();
    await cleanup(view);
  });
});

const openPolicy = {
  allowedModels: null,
  allowedWorkspaces: null,
  allowPersonalWorkspaces: true,
  version: 2,
};

describe("One Models page for the organization and the workspace", () => {
  const everyone = {
    ownerWorkspaceId: null,
    everyWorkspace: true,
    workspaceIds: [],
    personalWorkspaces: true,
    people: null,
  };
  const orgAccounts = {
    accounts: [
      codexAccount({ id: "org-1", label: "Company plan", source: "organization", reach: everyone }),
    ],
    activeAccountId: "org-1",
    settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: "org-1" },
  };
  const routeOrganizationReads = () =>
    client.requestJson.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
        return orgAccounts;
      }
      if (method === "GET") throw new Error(`unexpected read ${path}`);
      return {};
    });

  test.each([
    // A workspace's page reads an account that reaches it like any other.
    { defaults: true, count: 0 },
    { defaults: true, count: null },
  ])(
    "organization reset counts preserve zero and fall back only when unknown: %j",
    async ({ defaults, count }) => {
      organizationAdmin = true;
      organizationList = defaults;
      const resetAccount = codexAccount({
        id: "org-1",
        label: "Company plan",
        source: "organization",
        resetCreditAvailableCount: 3,
      });
      const orgOverview = overviewFor("org-1", 40).accounts["org-1"]!;
      orgOverview.resetCredits.availableCount = count;
      client.requestJson.mockImplementation(async (method: string, path: string) => {
        if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
          return { ...orgAccounts, accounts: [resetAccount] };
        }
        if (method === "GET" && path.endsWith("/org-1/overview")) return orgOverview;
        if (method === "GET") throw new Error(`unexpected read ${path}`);
        return {};
      });
      const view = await render();
      try {
        const row = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
          (candidate) => candidate.textContent?.includes("Company plan"),
        )!;
        if (count === 0) expect(row.textContent).not.toContain("usage limit reset");
        else expect(row.textContent).toContain("3 usage limit resets");
      } finally {
        await cleanup(view);
      }
    },
  );

  test.each([
    { saved: true, row: "Week60% left" },
    { saved: false, row: "Usage unavailable" },
  ])(
    "a failed live check shows the last saved reading on the row and the page alike: %j",
    async ({ saved, row: rowText }) => {
      organizationAdmin = true;
      organizationList = true;
      const account = codexAccount({ id: "org-1", label: "Company plan", source: "organization" });
      const overview = overviewFor("org-1", saved ? 60 : null).accounts["org-1"]!;
      // As the server answers when ChatGPT couldn't be asked: the saved reading, if any.
      overview.usage = {
        ...overview.usage,
        source: saved ? "cache" : "none",
        error: "unavailable",
      };
      client.requestJson.mockImplementation(async (method: string, path: string) => {
        if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
          return { ...orgAccounts, accounts: [account] };
        }
        if (method === "GET" && path.endsWith("/org-1/overview")) return overview;
        if (method === "GET") throw new Error(`unexpected read ${path}`);
        return {};
      });
      const view = await render();
      try {
        const orgRow = [
          ...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]"),
        ].find((candidate) => candidate.textContent?.includes("Company plan"))!;
        expect(orgRow.textContent).toContain(rowText);
        if (saved) expect(orgRow.textContent).not.toContain("Usage unavailable");
        await act(async () => orgRow.querySelector<HTMLElement>("[data-row-action]")!.click());
        await flush();
        await flush();
        const page = view.container.textContent ?? "";
        expect(page).toContain("Couldn't check usage. Try again in a moment.");
        if (saved) expect(page).toContain("Week60% left");
      } finally {
        await cleanup(view);
      }
    },
  );

  test.each([true])(
    "an organization account's row and page use the current resets rather than the cached count (defaults=%s)",
    async (defaults) => {
      organizationAdmin = true;
      organizationList = defaults;
      const resetAccount = codexAccount({
        id: "org-1",
        label: "Company plan",
        source: "organization",
        resetCreditAvailableCount: 3,
      });
      const credit = (id: string, title: string) => ({
        id,
        resetType: "codexRateLimits" as const,
        status: "available" as const,
        grantedAt: 1_700_000_000,
        expiresAt: null,
        title,
        description: null,
        actionable: true,
      });
      const overviewPath = "/v1/organizations/organization-a/codex/accounts/org-1/overview";
      const orgOverview = {
        ...overviewFor("org-1", 40).accounts["org-1"]!,
        resetCredits: {
          source: "provider",
          fetchedAt: new Date().toISOString(),
          stale: false,
          error: null,
          detailState: "detailed",
          detailsComplete: true,
          availableCount: 2,
          credits: [
            credit(`credit-a-${defaults}`, "Weekly reset"),
            credit(`credit-b-${defaults}`, "Bonus reset"),
          ],
        },
        canRedeem: true,
        canResumeRedemption: true,
        redemptionAccess: { ownership: "current_human", canClaimUnownedViaReconnect: false },
      };
      client.requestJson.mockImplementation(async (method: string, path: string) => {
        if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
          return { ...orgAccounts, accounts: [resetAccount] };
        }
        if (method === "GET" && path === overviewPath) return orgOverview;
        if (method === "GET") throw new Error(`unexpected read ${path}`);
        return {};
      });
      const sent: { url: string; init: RequestInit }[] = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        sent.push({ url, init });
        return new Response(
          JSON.stringify({
            attemptId: JSON.parse(String(init.body)).attemptId,
            confirmationToken: "signed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            resumable: false,
            recoveryStatus: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;
      const view = await render();
      try {
        // The row says how many are waiting, though no workspace has to use it.
        const orgRow = [
          ...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]"),
        ].find((row) => row.textContent?.includes("Company plan"))!;
        expect(orgRow.textContent).toContain("2 usage limit resets");
        expect(orgRow.textContent).not.toContain("3 usage limit resets");
        await act(async () => orgRow.querySelector<HTMLElement>("[data-row-action]")!.click());
        await flush();
        await flush();
        const text = view.container.textContent ?? "";
        expect(text).toContain("Usage limit resets (2)");
        expect(text).toContain("Owners and admins of the organization can redeem them here.");
        expect(text).not.toContain("Connect for this workspace");
        expect(client.requestJson).toHaveBeenCalledWith("GET", overviewPath);
        await act(async () => button(view.container, "Redeem Weekly reset")!.click());
        await flush();
        // Prepared on the organization's route with the browser cookie only.
        expect(sent).toHaveLength(1);
        expect(sent[0]!.url).toContain(
          "/v1/organizations/organization-a/codex/accounts/org-1/reset-credits/prepare",
        );
        expect(sent[0]!.init.credentials).toBe("include");
        expect(new Headers(sent[0]!.init.headers).get("authorization")).toBeNull();
        expect(JSON.parse(String(sent[0]!.init.body))).toMatchObject({
          creditId: `credit-a-${defaults}`,
        });
        expect(document.body.textContent).toContain("Redeem this usage limit reset?");
      } finally {
        globalThis.fetch = originalFetch;
        await cleanup(view);
      }
    },
  );

  test("Connect provider connects for the organization, every workspace by default", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      expect(view.container.textContent).toContain(
        "Connect it once for Acme, then choose who can use it.",
      );
      // No peer "this workspace only" choice on the picker any more.
      expect(view.container.textContent).not.toContain("Connect for Design preview only");
      const codexRow = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")]
        .find((row) => row.textContent?.includes("Codex"))!
        .querySelector<HTMLElement>("[data-row-action]")!;
      await act(async () => codexRow.click());
      await flush();
      const text = view.container.textContent ?? "";
      // The organization's Connect Codex, every workspace chosen.
      expect(text).toContain(
        "Sign in with the ChatGPT account whose plan pays for work across Acme.",
      );
      expect(text).toContain("Available in");
      expect(text).toContain("All workspaces in Acme");
      expect(text).toContain("Members can use it in their own Personal workspace");
      expect(
        view.container.querySelector<HTMLElement>('[data-slot=choice-card][data-state="checked"]')
          ?.textContent,
      ).toContain("All workspaces in Acme");
      // Owning it by this workspace is not a choice here: it would read the
      // same as "Selected workspaces" with this one ticked.
      expect(text).not.toContain("Advanced");
      expect(text).not.toContain("Connect for Design preview only");
    } finally {
      await cleanup(view);
    }
  });

  test("Selected workspaces lists the organization's workspaces and Personal workspaces as one choice", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:codex" }));
      await flush();
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=choice-card]"),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      await act(async () => selected.click());
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain("Design preview (this workspace)");
      expect(text).toContain("Platform");
      expect(text).toContain("Personal workspaces");
      // The label says it; no description restating it.
      expect(text).not.toContain("It's all of them or none.");
      // Admins only ever see shared workspaces here, never someone's Personal one.
      // Read page by page without access rosters.
      expect(client.getOrganizationAdministrationOverview).toHaveBeenCalledWith("organization-a", {
        limit: 200,
        memberLimit: 0,
      });
    } finally {
      await cleanup(view);
    }
  });

  test("an organization Claude subscription reaches Personal workspaces, like Codex", async () => {
    organizationAdmin = true;
    context.clientConfig.claudeSubscriptionEnabled = true;
    routeOrganizationReads();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:claude_subscription" }));
      await flush();
      const everyWorkspaceText = view.container.textContent ?? "";
      expect(everyWorkspaceText).toContain("Members can use it in their own Personal workspace");
      expect(everyWorkspaceText).not.toContain("can't be used in Personal workspaces");
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=choice-card]"),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      await act(async () => selected.click());
      await flush();
      const personal = [
        ...view.container.querySelectorAll<HTMLElement>("[role=checkbox], input[type=checkbox]"),
      ].find((box) => box.closest("div")?.textContent?.includes("Personal workspaces"));
      expect(personal).toBeDefined();
      expect(
        personal!.hasAttribute("disabled") || personal!.getAttribute("aria-disabled") === "true",
      ).toBe(false);
      expect(view.container.textContent).not.toContain("can't be used there");
    } finally {
      await cleanup(view);
    }
  });

  test("an organization key is offered to Personal workspaces like a subscription, and its choice is saved after connecting", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: openPolicy,
      workspaces: [],
      models: [],
      personalWorkspacesSupported: true,
    }));
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:openrouter" }));
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain("Members can use it in their own Personal workspace");
      expect(text).not.toContain("can't be used in Personal workspaces");
      expect(text).not.toContain("can't be used there");
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=choice-card]"),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      await act(async () => selected.click());
      await flush();
      const personal = [
        ...view.container.querySelectorAll<HTMLElement>("[role=checkbox], input[type=checkbox]"),
      ].find((box) => box.closest("div")?.textContent?.includes("Personal workspaces"))!;
      expect(
        personal.hasAttribute("disabled") || personal.getAttribute("aria-disabled") === "true",
      ).toBe(false);
      await act(async () => personal.click());
      await flush();
      const input = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="OpenRouter API key"], input[aria-label*="OpenRouter"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "sk-or-test",
        );
        const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        const props = (
          input as unknown as Record<
            string,
            { onChange?: (event: { target: HTMLInputElement }) => void }
          >
        )[reactPropsKey ?? ""];
        props?.onChange?.({ target: input });
      });
      await act(async () => button(view.container, "Connect OpenRouter")!.click());
      await flush();
      await flush();
      expect(client.upsertOrganizationModelProviderConnection).toHaveBeenCalled();
      expect(client.updateModelConnectionAccess).toHaveBeenCalledWith(
        {
          scope: "organizations",
          scopeId: "organization-a",
          kind: "openrouter",
          connectionId: "current",
        },
        { ...openPolicy, allowedWorkspaces: ["workspace-a"], allowPersonalWorkspaces: true },
      );
    } finally {
      await cleanup(view);
    }
  });

  test("an organization key whose workspaces leave this one out is not available here, a Personal workspace included", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    client.getOrganizationModelProviderConnection.mockImplementation(async (...args: unknown[]) =>
      args[1] === "openrouter" ? { status: "active", version: 1 } : null,
    );
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: { ...openPolicy, allowedWorkspaces: ["workspace-b"], allowPersonalWorkspaces: false },
      workspaces: [],
      models: [],
      personalWorkspacesSupported: true,
    }));
    const view = await render();
    try {
      await flush();
      const row = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
        (candidate) => candidate.textContent?.includes("OpenRouter"),
      )!;
      expect(row.textContent).toContain("Not available here");
      expect(row.textContent).not.toContain("Not available in");
    } finally {
      await cleanup(view);
    }
    // A Personal workspace is left out the same way, by the key's own
    // Personal workspaces switch.
    personalWorkspace = true;
    const personal = await render();
    try {
      await flush();
      const row = [
        ...personal.container.querySelectorAll<HTMLElement>("[data-slot=list-row]"),
      ].find((candidate) => candidate.textContent?.includes("OpenRouter"))!;
      expect(row.textContent).toContain("Not available here");
      expect(row.textContent).not.toContain("Shared workspaces only");
    } finally {
      await cleanup(personal);
    }
    // With the switch on, the key serves the Personal workspace.
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: { ...openPolicy, allowedWorkspaces: ["workspace-b"], allowPersonalWorkspaces: true },
      workspaces: [],
      models: [],
      personalWorkspacesSupported: true,
    }));
    const reached = await render();
    try {
      await flush();
      const row = [...reached.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")].find(
        (candidate) => candidate.textContent?.includes("OpenRouter"),
      )!;
      expect(row.textContent).not.toContain("Not available here");
    } finally {
      await cleanup(reached);
      client.getOrganizationModelProviderConnection.mockImplementation(async () => null);
    }
  });

  test("an organization Opper key connects through the generic provider rail with its workspace choice", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: openPolicy,
      workspaces: [],
      models: [],
      personalWorkspacesSupported: false,
    }));
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:opper" }));
      await flush();
      expect(view.container.textContent).not.toContain("can't be used in Personal workspaces");
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=choice-card]"),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      await act(async () => selected.click());
      await flush();
      const input = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Organization Opper API key"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "op-test",
        );
        const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
        const props = (
          input as unknown as Record<
            string,
            { onChange?: (event: { target: HTMLInputElement }) => void }
          >
        )[reactPropsKey ?? ""];
        props?.onChange?.({ target: input });
      });
      await act(async () => button(view.container, "Connect Opper")!.click());
      await flush();
      await flush();
      expect(client.upsertOrganizationModelProviderConnection).toHaveBeenCalledWith(
        "organization-a",
        "opper",
        expect.objectContaining({ apiKey: "op-test" }),
      );
      expect(client.updateModelConnectionAccess).toHaveBeenCalledWith(
        {
          scope: "organizations",
          scopeId: "organization-a",
          kind: "opper",
          connectionId: "current",
        },
        { ...openPolicy, allowedWorkspaces: ["workspace-a"], allowPersonalWorkspaces: false },
      );
    } finally {
      await cleanup(view);
    }
  });

  /** Types into a controlled input the way React reads it. */
  async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      const reactPropsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
      const props = (
        input as unknown as Record<
          string,
          {
            onChange?: (event: { target: HTMLInputElement }) => void;
            onBlur?: (event: { target: HTMLInputElement }) => void;
          }
        >
      )[reactPropsKey ?? ""];
      props?.onChange?.({ target: input });
      props?.onBlur?.({ target: input });
    });
  }

  const AZURE_CONNECTION = {
    providerKind: "azure_openai",
    status: "active",
    version: 1,
    endpoint: "https://acme.openai.azure.com/openai/v1",
    createdAt: "2026-10-17T12:00:00.000Z",
    updatedAt: "2026-10-17T12:00:00.000Z",
  };

  test("an organization Azure OpenAI key needs its resource endpoint and saves it with the key", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: openPolicy,
      workspaces: [],
      models: [],
      personalWorkspacesSupported: false,
    }));
    // The server keeps what was saved, so the page's re-read finds it connected.
    let saved = false;
    client.getOrganizationModelProviderConnection.mockImplementation(async (...args: unknown[]) =>
      args[1] === "azure_openai" && saved ? AZURE_CONNECTION : null,
    );
    client.upsertOrganizationModelProviderConnection.mockImplementation(async () => {
      saved = true;
      return AZURE_CONNECTION;
    });
    const view = await render();
    try {
      // Connect provider lists it for the organization.
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      const choice = [...view.container.querySelectorAll<HTMLElement>("[data-row-action]")].find(
        (candidate) => candidate.closest("[data-slot=list-row]")?.textContent?.includes("Azure"),
      );
      expect(choice).toBeDefined();
      await act(async () => choice!.click());
      await flush();
      expect(lastNavigation?.search.view).toBe("connect-org:azure_openai");

      const key = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI API key"]',
      )!;
      const endpoint = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI endpoint"]',
      )!;
      const deployment = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI deployment name"]',
      )!;
      expect(key.type).toBe("password");
      expect(endpoint.placeholder).toBe("https://RESOURCE.openai.azure.com");
      await typeInto(key, "azure-secret-key");
      // No endpoint, or one that isn't an Azure OpenAI resource, can't be saved.
      expect(button(view.container, "Connect Azure OpenAI")!.disabled).toBe(true);
      await typeInto(endpoint, "https://proxy.example.com/openai/v1");
      expect(button(view.container, "Connect Azure OpenAI")!.disabled).toBe(true);
      expect(view.container.textContent).toContain(
        "Paste the endpoint of your Azure OpenAI or Foundry resource, like https://RESOURCE.openai.azure.com.",
      );
      expect(client.upsertOrganizationModelProviderConnection).not.toHaveBeenCalled();

      // A deployment's Target URI from Foundry names the resource and the deployment.
      await typeInto(
        endpoint,
        "https://Acme.cognitiveservices.azure.com/openai/deployments/gpt-6-sol/chat/completions?api-version=2025-01-01-preview",
      );
      expect(deployment.value).toBe("gpt-6-sol");
      expect(view.container.textContent).toContain("https://acme.openai.azure.com");
      expect(button(view.container, "Connect Azure OpenAI")!.disabled).toBe(false);
      await act(async () => button(view.container, "Connect Azure OpenAI")!.click());
      await flush();
      await flush();
      expect(client.upsertOrganizationModelProviderConnection).toHaveBeenCalledTimes(1);
      // One request: the key, its endpoint and the first deployment, checked together.
      expect(client.upsertOrganizationModelProviderConnection).toHaveBeenCalledWith(
        "organization-a",
        "azure_openai",
        {
          operationId: expect.any(String),
          expectedVersion: 0,
          apiKey: "azure-secret-key",
          endpoint: "https://acme.openai.azure.com",
          models: ["gpt-6-sol"],
        },
      );
      // Its page names the saved endpoint and never the key.
      expect(lastNavigation?.search.account).toBe("org:gateway:azure_openai");
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Azure OpenAI");
      expect(view.container.textContent).toContain("https://acme.openai.azure.com/openai/v1");
      expect(view.container.textContent).toContain("Deployments");
      expect(view.container.innerHTML).not.toContain("azure-secret-key");
    } finally {
      await cleanup(view);
      client.getOrganizationModelProviderConnection.mockImplementation(async () => null);
      client.upsertOrganizationModelProviderConnection.mockImplementation(async () => ({
        id: "org-key",
        status: "active",
        version: 1,
      }));
    }
  });

  test("Azure OpenAI deployments are added by exact name once the organization is connected", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    let connected = false;
    client.getOrganizationModelProviderConnection.mockImplementation(async (...args: unknown[]) =>
      args[1] === "azure_openai" && connected ? AZURE_CONNECTION : null,
    );
    // The server keeps the deployments it accepted, so the page's re-read lists them.
    const deployments: unknown[] = [];
    client.listOrganizationProviderCustomModels.mockImplementation(async (...args: unknown[]) => ({
      models: args[1] === "azure_openai" ? [...deployments] : [],
    }));
    client.createOrganizationProviderCustomModel.mockImplementation(
      async (...args: unknown[]): Promise<unknown> => {
        const model = {
          id: `org-model-${deployments.length}`,
          upstreamModelId: (args[2] as { upstreamModelId: string }).upstreamModelId,
          label: null,
          version: 1,
          createdAt: "2026-10-17T12:00:00.000Z",
          updatedAt: "2026-10-17T12:00:00.000Z",
        };
        deployments.push(model);
        return model;
      },
    );
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: openPolicy,
      workspaces: [],
      models: [],
      personalWorkspacesSupported: false,
    }));
    const view = await render();
    try {
      // Not connected: deployments come after connecting, so there's nothing to type yet.
      await act(async () => navigateTo({ account: "org:gateway:azure_openai" }));
      await flush();
      expect(view.container.textContent).toContain(
        "Deployments can be added after Azure OpenAI is connected.",
      );
      expect(
        view.container.querySelector('input[aria-label="Azure OpenAI deployment name"]'),
      ).toBeNull();
    } finally {
      await cleanup(view);
    }

    connected = true;
    const page = await render();
    try {
      await act(async () => navigateTo({ account: "org:gateway:azure_openai" }));
      await flush();
      const text = page.container.textContent ?? "";
      expect(text).toContain("Deployments");
      expect(text).toContain("Add a deployment");
      expect(text).toContain("checked against the organization's endpoint before it is saved");
      // The endpoint is the only connection detail shown; the key is write-only.
      expect(text).toContain("https://acme.openai.azure.com/openai/v1");
      expect(text).toContain("Stored encrypted");
      const input = page.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI deployment name"]',
      )!;
      expect(input.placeholder).toBe("gpt-6.2-sol");
      await typeInto(input, "gpt 6.1 sol");
      expect(button(page.container, "Add deployment")!.disabled).toBe(true);
      expect(page.container.textContent).toContain(
        "Use the exact deployment name: letters, numbers, dots, underscores or hyphens.",
      );
      // A deployment Azure refuses is checked once, not asked about again.
      const { OpenGeniApiError } = await import("@opengeni/sdk/browser");
      client.createOrganizationProviderCustomModel.mockImplementationOnce(async () => {
        throw new OpenGeniApiError(422, "", { mutation: true });
      });
      await typeInto(input, "missing-deployment");
      await act(async () => button(page.container, "Add deployment")!.click());
      await flush();
      await flush();
      expect(client.createOrganizationProviderCustomModel).toHaveBeenCalledTimes(1);
      expect(page.container.querySelector('[aria-label="Deployments on Azure OpenAI"]')).toBeNull();

      await typeInto(input, "gpt-6.1-sol");
      expect(button(page.container, "Add deployment")!.disabled).toBe(false);
      await act(async () => button(page.container, "Add deployment")!.click());
      await flush();
      await flush();
      expect(client.createOrganizationProviderCustomModel).toHaveBeenCalledTimes(2);
      expect(client.createOrganizationProviderCustomModel).toHaveBeenLastCalledWith(
        "organization-a",
        "azure_openai",
        { operationId: expect.any(String), upstreamModelId: "gpt-6.1-sol" },
      );
      const list = page.container.querySelector<HTMLElement>(
        '[aria-label="Deployments on Azure OpenAI"]',
      );
      expect(list?.textContent).toContain("gpt-6.1-sol");
      // A workspace's own Azure key stays a direct connection, not a Models account.
      expect(page.container.textContent).not.toContain("Connect a key for Design preview");
    } finally {
      await cleanup(page);
      client.getOrganizationModelProviderConnection.mockImplementation(async () => null);
      client.listOrganizationProviderCustomModels.mockImplementation(async () => ({ models: [] }));
      client.createOrganizationProviderCustomModel.mockImplementation(
        async (...args: unknown[]): Promise<unknown> => ({
          id: "org-model",
          upstreamModelId: (args[2] as { upstreamModelId: string }).upstreamModelId,
          label: null,
          version: 1,
          createdAt: "2026-10-17T12:00:00.000Z",
          updatedAt: "2026-10-17T12:00:00.000Z",
        }),
      );
    }
  });

  test("a member connects their own account in their Personal workspace", async () => {
    personalWorkspace = true;
    const view = await render();
    try {
      expect(button(view.container, /Connect provider/)).toBeDefined();
      expect(view.container.textContent).not.toContain("can add accounts");
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      expect(view.container.textContent).toContain(
        "It pays for models in your Personal workspace, so only you use it.",
      );
      // SuperGrok is the person's own account here.
      expect(view.container.textContent).toContain("SuperGrok");
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
      // Organization pages still refuse.
      await act(async () => navigateTo({ view: "connect-org:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).not.toBe("Connect Codex");
    } finally {
      await cleanup(view);
    }
  });

  test("a Personal workspace shows its rules and Codex's switch exactly when its owner can change them", async () => {
    personalWorkspace = true;
    // The server says its owner, acting as themselves, can change them.
    const owner = await render();
    try {
      const text = owner.container.textContent ?? "";
      expect(text).toContain("Using subscriptions");
      expect(text).toContain("Your Personal workspace uses the defaults for every rule.");
      expect(text).toContain("Turn off Codex");
    } finally {
      await cleanup(owner);
    }
    // Otherwise (for example a local Personal workspace) it follows the organization.
    const settings = client.getWorkspaceModelAccountSettings.getMockImplementation()!;
    client.getWorkspaceModelAccountSettings.mockImplementation(async () => ({
      ...(await settings()),
      canEdit: false,
    }));
    const { clearSharedQueries } = await import("@opengeni/react/app/lib/shared-query");
    clearSharedQueries(client);
    const follower = await render();
    try {
      const text = follower.container.textContent ?? "";
      expect(text).not.toContain("Using subscriptions");
      expect(text).not.toContain("Turn off Codex");
    } finally {
      await cleanup(follower);
      client.getWorkspaceModelAccountSettings.mockImplementation(settings);
    }
  });

  // A regular organization member owns their Personal workspace without
  // `workspace:admin` there; the API refuses the workspace's scope (403), so
  // their Claude subscription is connected as their own.
  for (const [administrator, expected] of [
    [false, "user"],
    [true, "workspace"],
  ] as const)
    test(`Claude in a Personal workspace connects with scope ${expected}`, async () => {
      personalWorkspace = true;
      workspaceAdministrator = administrator;
      context.clientConfig.claudeSubscriptionEnabled = true;
      const save = mock(async () => ({
        accountId: "10000000-0000-4000-8000-000000000004",
        connected: true,
        credentialVersion: 1,
      }));
      Object.assign(client, { connectClaudeSubscriptionSetupToken: save });
      const view = await render();
      try {
        await act(async () => navigateTo({ view: "connect:claude_subscription" }));
        await flush();
        expect(view.container.querySelector("h1")?.textContent).toBe("Connect Claude subscription");
        // A Personal workspace offers no audience choice.
        expect(view.container.textContent).not.toContain("Only me");
        await act(async () => button(view.container, /^Setup token$/)!.click());
        await flush();
        const input = view.container.querySelector<HTMLInputElement>(
          'input[aria-label="Claude subscription setup token"]',
        )!;
        expect(input).not.toBeNull();
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            input,
            "sk-ant-oat01-synthetic-fixture",
          );
          const propKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
          (input as any)[propKey].onChange({ target: input });
        });
        await act(async () =>
          input
            .closest("form")!
            .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
        );
        await flush();
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0]).toEqual([
          "workspace-a",
          expect.objectContaining({ scope: expected }),
        ] as never);
      } finally {
        await cleanup(view);
      }
    });

  // SuperGrok is the person's own in their Personal workspace and for a
  // shared workspace's member; a shared workspace's admin chooses.
  for (const [personal, administrator, choice, expected] of [
    [true, false, null, "user"],
    [false, false, null, "user"],
    [false, true, "Everyone in this workspace", "workspace"],
    [false, true, "Only me", "user"],
  ] as const)
    test(`SuperGrok ${personal ? "in a Personal workspace" : administrator ? `for a shared workspace's admin (${choice})` : "for a shared workspace's member"} connects with scope ${expected}`, async () => {
      personalWorkspace = personal;
      workspaceSettingsAdmin = administrator;
      workspaceAdministrator = administrator;
      const start = mock(async () => {
        throw new Error("stop after start");
      });
      Object.assign(client, { supergrokConnectStart: start });
      const view = await render();
      try {
        await act(async () => navigateTo({ view: "connect:supergrok" }));
        await flush();
        expect(view.container.querySelector("h1")?.textContent).toBe("Connect SuperGrok");
        if (choice) {
          const card = [
            ...view.container.querySelectorAll<HTMLElement>("[role=radio], button"),
          ].find((candidate) => candidate.textContent?.includes(choice));
          await act(async () => card!.click());
          await flush();
        } else {
          // No audience choice: the account is the person's own.
          expect(view.container.textContent).not.toContain("Everyone in this workspace");
        }
        await act(async () => button(view.container, /Sign in with xAI/)!.click());
        await flush();
        expect(start).toHaveBeenCalledWith("workspace-a", expected);
      } finally {
        await cleanup(view);
      }
    });

  test("SUB-OWN-09: a shared workspace's admin connects every provider for the workspace, Codex too", async () => {
    context.clientConfig.claudeSubscriptionEnabled = true;
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      const text = view.container.textContent ?? "";
      expect(text).toContain("Connect it for everyone in Design preview.");
      // The same providers, in the same order, as the organization's Connect provider.
      expect(connectChoiceTitles(view.container)).toEqual(ALL_CONNECT_CHOICES);
      expect(unavailableChoices(view.container)).toEqual([]);
      // Codex signs in for this workspace, not for the organization.
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
      expect(view.container.textContent).toContain(
        "It will belong to Design preview: everyone here can use it. Design preview's admins and Acme's owners and admins can change or remove it.",
      );
      expect(view.container.textContent).not.toContain("Available in");
    } finally {
      await cleanup(view);
    }
  });

  test("Claude Code (API key) is listed only when the deployment offers it, and opens the Anthropic API-key step with its explanation", async () => {
    context.clientConfig.claudeSubscriptionEnabled = true;
    context.clientConfig.claudeCodeApiKeyEnabled = true;
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      // Next to the Claude subscription row, which is unchanged.
      expect(connectChoiceTitles(view.container)).toEqual([
        "Codex",
        "Claude subscription",
        CLAUDE_CODE_API_CHOICE,
        ...ALL_CONNECT_CHOICES.slice(2),
      ]);
      await act(async () => navigateTo({ view: "connect:claude_code_api" }));
      await flush();
      // The same API-key connection as the Anthropic row, introduced.
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Anthropic API");
      expect(view.container.textContent).toContain("Max, Ultra and Team plans include monthly API");
      expect(view.container.textContent).toContain("Paste the key below.");
      await act(async () => navigateTo({ view: "connect:anthropic" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Anthropic API");
      expect(view.container.textContent).not.toContain("Paste the key below.");
    } finally {
      context.clientConfig.claudeCodeApiKeyEnabled = false;
      await cleanup(view);
    }
  });

  test("an organization admin's Claude Code (API key) step explains the credits above who can use it", async () => {
    asOrganizationAdmin();
    context.clientConfig.claudeCodeApiKeyEnabled = true;
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:claude_code_api" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Anthropic API");
      const text = view.container.textContent ?? "";
      expect(text).toContain("Paste the key below.");
      expect(text).toContain("Available in");
      expect(text.indexOf("Paste the key below.")).toBeLessThan(text.indexOf("Available in"));
    } finally {
      context.clientConfig.claudeCodeApiKeyEnabled = false;
      await cleanup(view);
    }
  });

  test("Claude Code (API key) is not reachable while the deployment does not offer it", async () => {
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(connectChoiceTitles(view.container)).not.toContain(CLAUDE_CODE_API_CHOICE);
      await act(async () => navigateTo({ view: "connect:claude_code_api" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe(
        "Claude Code (API key) is not enabled",
      );
    } finally {
      await cleanup(view);
    }
  });

  test("a shared workspace's admin connects Azure OpenAI and a custom endpoint with the organization's steps", async () => {
    const saved: ConnectionMetadata[] = [];
    client.listConnections.mockImplementation(async () => [...saved]);
    client.createConnection.mockImplementation(
      async (_workspaceId: string, request: Record<string, unknown>) => {
        const connection = {
          id: `workspace-key-${saved.length}`,
          providerDomain: request.providerDomain as string,
          kind: "api_key",
          subjectId: null,
          status: "active",
          version: 1,
          metadata: request.metadata as Record<string, unknown>,
        } as unknown as ConnectionMetadata;
        saved.push(connection);
        return connection;
      },
    );
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      const azure = connectChoiceRows(view.container).find((row) =>
        row.textContent?.startsWith("Azure OpenAI"),
      )!;
      await act(async () => azure.querySelector<HTMLElement>("[data-row-action]")!.click());
      await flush();
      expect(lastNavigation?.search.view).toBe("connect:azure_openai");
      // The organization's Azure step: endpoint, deployment and key, said to belong here.
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Azure OpenAI");
      expect(view.container.textContent).toContain("It will belong to Design preview");
      const endpoint = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI endpoint"]',
      )!;
      const deployment = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI deployment name"]',
      )!;
      const key = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Azure OpenAI API key"]',
      )!;
      // Workspace keys sign in with a key only.
      expect(view.container.textContent).not.toContain("Microsoft Entra");
      await typeInto(
        endpoint,
        "https://design.openai.azure.com/openai/deployments/gpt-6-sol/chat/completions?api-version=2025-01-01-preview",
      );
      expect(deployment.value).toBe("gpt-6-sol");
      await typeInto(key, "azure-workspace-key");
      await act(async () => button(view.container, "Connect Azure OpenAI")!.click());
      await flush();
      await flush();
      expect(client.createConnection).toHaveBeenCalledTimes(1);
      expect(client.createConnection).toHaveBeenCalledWith(
        "workspace-a",
        expect.objectContaining({
          providerDomain: "design.openai.azure.com",
          kind: "api_key",
          subjectId: null,
          credential: { apiKey: "azure-workspace-key" },
          verifyModelAccess: true,
          operationId: expect.any(String),
          metadata: expect.objectContaining({
            credentialRole: "direct_azure_openai",
            directModelProvider: {
              provider: "azure_openai",
              endpoint: "https://design.openai.azure.com/openai/v1",
              model: "gpt-6-sol",
            },
          }),
        }),
      );
      expect(client.upsertOrganizationModelProviderConnection).not.toHaveBeenCalled();
      // Back on the workspace's list, with the key among its accounts.
      expect(lastNavigation?.search.view).toBeUndefined();
      await flush();
      const row = rowsNamed(view.container, "gpt-6-sol").find((candidate) =>
        candidate.textContent?.startsWith("Azure OpenAI"),
      );
      expect(row).toBeDefined();
      expect(view.container.textContent).not.toContain(
        "OpenAI, Azure OpenAI and compatible endpoints",
      );

      // A custom endpoint is the same step as the organization's, saved here.
      await act(async () => navigateTo({ view: "connect:openai_compatible" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect a custom endpoint");
      await typeInto(
        view.container.querySelector<HTMLInputElement>(
          'input[placeholder="https://api.example.com/v1"]',
        )!,
        "https://models.example.com/v1",
      );
      await typeInto(
        view.container.querySelector<HTMLInputElement>('input[aria-label="Endpoint API key"]')!,
        "endpoint-key",
      );
      await typeInto(
        view.container.querySelector<HTMLInputElement>('input[placeholder="provider/model-name"]')!,
        "acme/coder-1",
      );
      await act(async () => button(view.container, "Connect endpoint")!.click());
      await flush();
      await flush();
      expect(client.createConnection).toHaveBeenLastCalledWith(
        "workspace-a",
        expect.objectContaining({
          providerDomain: "models.example.com",
          verifyModelAccess: true,
          metadata: expect.objectContaining({
            credentialRole: "direct_openai_compatible",
            directModelProvider: expect.objectContaining({
              provider: "openai_compatible",
              baseUrl: "https://models.example.com/v1",
              model: "acme/coder-1",
            }),
          }),
        }),
      );

      // A key is optional: a local model server often needs none, and the
      // server decides whether this deployment can reach a local address.
      await act(async () => navigateTo({ view: "connect:openai_compatible" }));
      await flush();
      await typeInto(
        view.container.querySelector<HTMLInputElement>(
          'input[placeholder="https://api.example.com/v1"]',
        )!,
        "http://localhost:11434/v1",
      );
      await typeInto(
        view.container.querySelector<HTMLInputElement>('input[placeholder="provider/model-name"]')!,
        "llama3.2",
      );
      expect(view.container.textContent).toContain("Leave it empty if your endpoint needs no key.");
      await act(async () => button(view.container, "Connect endpoint")!.click());
      await flush();
      await flush();
      expect(client.createConnection).toHaveBeenLastCalledWith(
        "workspace-a",
        expect.objectContaining({
          providerDomain: "localhost",
          credential: { apiKey: "" },
          metadata: expect.objectContaining({
            directModelProvider: expect.objectContaining({
              baseUrl: "http://localhost:11434/v1",
              model: "llama3.2",
            }),
          }),
        }),
      );

      // Google Vertex AI is a compatible endpoint: the key file is its key,
      // and the project and region make its address.
      await act(async () => navigateTo({ view: "connect:google_vertex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Google Vertex AI");
      expect(button(view.container, "Connect Vertex AI")!.disabled).toBe(true);
      const keyFile = JSON.stringify({
        type: "service_account",
        project_id: "acme-models",
        client_email: "opengeni@acme-models.iam.gserviceaccount.com",
        // The form only reads the file's shape; the API signs in with it.
        private_key: "a fixture, not a PRIVATE KEY",
      });
      const keyField = view.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Service account key file"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
          keyField,
          keyFile,
        );
        const propsKey = Object.keys(keyField).find((name) => name.startsWith("__reactProps$"));
        (
          keyField as unknown as Record<
            string,
            { onChange?: (event: { target: HTMLTextAreaElement }) => void }
          >
        )[propsKey ?? ""]?.onChange?.({ target: keyField });
      });
      // The project comes from the key file, and the region starts at global.
      expect(
        view.container.querySelector<HTMLInputElement>('input[placeholder="my-project-123"]')!
          .value,
      ).toBe("acme-models");
      expect(view.container.textContent).toContain(
        "Signs in as opengeni@acme-models.iam.gserviceaccount.com.",
      );
      // A bare Gemini ID gets Google's publisher prefix.
      await typeInto(
        view.container.querySelector<HTMLInputElement>(
          'input[placeholder="google/gemini-3.8-flash"]',
        )!,
        "gemini-3.8-flash",
      );
      await act(async () => button(view.container, "Connect Vertex AI")!.click());
      await flush();
      await flush();
      expect(client.createConnection).toHaveBeenLastCalledWith(
        "workspace-a",
        expect.objectContaining({
          providerDomain: "aiplatform.googleapis.com",
          credential: { apiKey: keyFile },
          verifyModelAccess: true,
          metadata: expect.objectContaining({
            credentialRole: "direct_openai_compatible",
            credentialLabel: "Vertex AI",
            directModelProvider: expect.objectContaining({
              provider: "openai_compatible",
              baseUrl:
                "https://aiplatform.googleapis.com/v1/projects/acme-models/locations/global/endpoints/openapi",
              model: "google/gemini-3.8-flash",
              api: "chat",
            }),
          }),
        }),
      );
      expect(client.listOrganizationCompatibleEndpoints).not.toHaveBeenCalled();
    } finally {
      await cleanup(view);
    }
  });

  test("a workspace's own key is listed with its accounts and disconnects after asking", async () => {
    let keys: ConnectionMetadata[] = [
      {
        id: "workspace-azure",
        providerDomain: "design.openai.azure.com",
        kind: "api_key",
        subjectId: null,
        status: "active",
        version: 1,
        metadata: {
          credentialRole: "direct_azure_openai",
          credentialLabel: "Azure OpenAI",
          directModelProvider: {
            provider: "azure_openai",
            endpoint: "https://design.openai.azure.com",
            model: "gpt-6-sol",
          },
        },
      } as unknown as ConnectionMetadata,
    ];
    client.listConnections.mockImplementation(async () => keys);
    client.deleteConnection.mockImplementation(async () => {
      keys = [];
    });
    const view = await render();
    try {
      const row = rowsNamed(view.container, "gpt-6-sol")[0]!;
      expect(row.textContent).toContain("Azure OpenAI");
      expect(row.textContent).toContain("API key");
      // The test renders menus as plain buttons.
      const disconnect = row.querySelector<HTMLButtonElement>("[data-menu-item]")!;
      expect(disconnect.textContent).toBe("Disconnect");
      await act(async () => disconnect.click());
      await flush();
      expect(document.body.textContent).toContain("Disconnect Azure OpenAI?");
      expect(client.deleteConnection).not.toHaveBeenCalled();
      const confirm = [
        ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
      ].find((candidate) => candidate.textContent?.trim() === "Disconnect")!;
      await act(async () => confirm.click());
      await flush();
      await flush();
      expect(client.deleteConnection).toHaveBeenCalledWith("workspace-a", "workspace-azure");
      expect(rowsNamed(view.container, "gpt-6-sol")).toHaveLength(0);
    } finally {
      await cleanup(view);
    }
  });

  const sharedAndPersonal: ModelsWorkspace[] = [
    {
      id: "workspace-a",
      name: "Design preview",
      personal: false,
      canManage: true,
      savedDefaultModel: null,
    },
    {
      id: "workspace-personal",
      name: "Personal",
      personal: true,
      canManage: true,
      savedDefaultModel: null,
    },
  ];
  const OWN_NOTE =
    "It will be yours. It pays for your Personal workspace and for the messages you send in Design preview, where it starts turned on. Nobody else can use it.";

  test("a shared workspace's member connects their own subscriptions right here", async () => {
    workspaceSettingsAdmin = false;
    context.clientConfig.claudeSubscriptionEnabled = true;
    organizationWorkspaces = sharedAndPersonal;
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      // Every provider is listed; keys for the whole workspace say who adds them.
      expect(connectChoiceTitles(view.container)).toEqual(ALL_CONNECT_CHOICES);
      expect(unavailableChoices(view.container)).toEqual(
        ALL_CONNECT_CHOICES.slice(3).map((title) => `${title}:Only admins can add API keys`),
      );
      expect(view.container.textContent).not.toContain("Open your Personal workspace");

      // Codex signs in from this workspace as theirs.
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
      expect(view.container.textContent).toContain(OWN_NOTE);
      expectConnectStepSpacing(view.container);
      await act(async () => button(view.container, /Sign in with ChatGPT/)!.click());
      await flush();
      expect(client.codexConnectStart).toHaveBeenCalledWith("workspace-a", { scope: "user" });

      // SuperGrok and Claude too, with no audience choice.
      const grokStart = mock(async () => {
        throw new Error("stop after start");
      });
      Object.assign(client, { supergrokConnectStart: grokStart });
      await act(async () => navigateTo({ view: "connect:supergrok" }));
      await flush();
      expect(view.container.textContent).toContain(OWN_NOTE);
      expectConnectStepSpacing(view.container);
      expect(view.container.textContent).not.toContain("Everyone in this workspace");
      await act(async () => button(view.container, /Sign in with xAI/)!.click());
      await flush();
      expect(grokStart).toHaveBeenCalledWith("workspace-a", "user");

      const save = mock(async () => ({
        accountId: "10000000-0000-4000-8000-000000000005",
        connected: true,
        credentialVersion: 1,
      }));
      Object.assign(client, { connectClaudeSubscriptionSetupToken: save });
      await act(async () => navigateTo({ view: "connect:claude_subscription" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Claude subscription");
      expect(view.container.textContent).toContain(OWN_NOTE);
      expectConnectStepSpacing(view.container);
      expect(view.container.textContent).not.toContain("Everyone in this workspace");
      await act(async () => button(view.container, /^Setup token$/)!.click());
      await flush();
      const input = view.container.querySelector<HTMLInputElement>(
        'input[aria-label="Claude subscription setup token"]',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          "sk-ant-oat01-synthetic-fixture",
        );
        const propKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
        (input as any)[propKey].onChange({ target: input });
      });
      await act(async () =>
        input
          .closest("form")!
          .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
      );
      await flush();
      expect(save.mock.calls[0]).toEqual([
        "workspace-a",
        expect.objectContaining({ scope: "user" }),
      ] as never);
    } finally {
      await cleanup(view);
    }
  });

  test("a shared workspace's member sees and manages their own subscriptions there, as Only you", async () => {
    workspaceSettingsAdmin = false;
    context.clientConfig.claudeSubscriptionEnabled = true;
    organizationWorkspaces = sharedAndPersonal;
    const ownClaudeId = "22222222-2222-4222-8222-222222222222";
    // The Personal workspace keeps them; the shared one lists none of them.
    client.listCodexAccounts.mockImplementation(async (workspaceId: string) =>
      workspaceId === "workspace-personal"
        ? {
            accounts: [
              codexAccount({ id: "own-codex", label: "My ChatGPT" }),
              codexAccount({ id: "org-codex", label: "Company plan", source: "organization" }),
            ],
            activeAccountId: "own-codex",
            source: { ...source, workspaceId: "workspace-personal", workspaceKind: "personal" },
            settings: {
              rotationEnabled: false,
              rotationStrategy: "sharded",
              activeCredentialId: "own-codex",
            },
          }
        : { ...accounts, accounts: [] },
    );
    client.listClaudeSubscriptionAccounts.mockImplementation(async (workspaceId?: unknown) => ({
      accounts:
        workspaceId === "workspace-personal"
          ? [
              {
                id: ownClaudeId,
                scope: "user",
                subject: "fixture-own",
                email: "me@example.test",
                label: "My Claude",
                plan: "claude_max",
                status: "active",
                active: true,
                allocatorEnabled: true,
                allocatorVersion: 1,
                version: 1,
                expiresAt: null,
                lastRefreshAt: null,
                lastError: null,
              },
            ]
          : [],
      activeAccountId: null,
      source: "workspace",
      settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: null },
    }));
    client.listSuperGrokAccounts.mockImplementation(async (workspaceId?: unknown) => ({
      accounts:
        workspaceId === "workspace-personal"
          ? [
              {
                id: "own-grok",
                scope: "user",
                subject: "xai-own",
                email: "me@example.test",
                label: "My SuperGrok",
                status: "active",
                active: true,
                allocatorEnabled: true,
                allocatorVersion: 1,
              },
            ]
          : [],
      activeAccountId: null,
      settings: { rotationEnabled: false, rotationStrategy: "sharded", activeCredentialId: null },
    }));
    const view = await render();
    try {
      const rows = [...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]")];
      const row = (label: string) => rows.find((each) => each.textContent?.includes(label));
      for (const label of ["My ChatGPT", "My Claude", "My SuperGrok"]) {
        expect(row(label)?.textContent).toContain("Only you");
      }
      // The organization's accounts in their Personal workspace aren't theirs.
      expect(row("Company plan")).toBeUndefined();
      // Opened and managed here, read through their Personal workspace.
      await act(async () =>
        row("My Claude")!.querySelector<HTMLElement>("[data-row-action]")!.click(),
      );
      await flush();
      await flush();
      expect(lastNavigation?.search).toMatchObject({
        workspace: "workspace-a",
        account: `claude:${ownClaudeId}`,
      });
      expect(view.container.querySelector("h1")?.textContent).toBe("My Claude");
      // Its page lists where it works for their own messages, asked from this workspace.
      expect(client.getOwnResourceReach).toHaveBeenCalledWith("workspace-a", {
        resourceKind: "subscription_connection",
        resourceId: ownClaudeId,
      });
      expect(view.container.textContent).toContain("Where it works");
      expect(
        view.container
          .querySelector('[aria-label="Use My Claude in Design preview"]')
          ?.getAttribute("aria-checked"),
      ).toBe("true");
      await act(async () => navigateTo({ account: "codex:own-codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("My ChatGPT");
      await act(async () => navigateTo({ account: "supergrok:own-grok" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("My SuperGrok");
    } finally {
      await cleanup(view);
    }
  });

  test("Organization settings > Models opens a shared workspace for a member who manages connections there, to connect their own", async () => {
    const { OrganizationModelsSection } = await import("./organization-models-section");
    context.clientConfig.claudeSubscriptionEnabled = true;
    const memberGrant = (workspaceId: string, permissions: string[]) => ({
      accountId: "organization-a",
      workspaceId,
      subjectId: "user:member",
      principalKind: "human_session",
      permissions,
    });
    const previous = { workspaces: context.workspaces, accessContext: context.accessContext };
    const setAccess = (sharedPermissions: string[]) => {
      context.workspaces = [
        { id: "workspace-a", accountId: "organization-a", kind: "shared", name: "Design preview" },
        { id: "workspace-b", accountId: "organization-a", kind: "shared", name: "Finance" },
        {
          id: "workspace-personal",
          accountId: "organization-a",
          kind: "personal",
          name: "Personal",
        },
      ];
      context.accessContext = {
        subjectId: "user:member",
        accountGrants: [{ accountId: "organization-a", permissions: [] }],
        workspaceGrants: [
          memberGrant("workspace-a", sharedPermissions),
          memberGrant("workspace-b", ["workspace:read"]),
          memberGrant("workspace-personal", ["workspace:read", "connections:write"]),
        ],
      } as never;
    };
    function Section() {
      useConsoleSharedQueries(client);
      const [search, setSearch] = useState<{
        account?: string;
        view?: ModelsView;
        workspace?: string;
      }>({ workspace: "workspace-a" });
      navigateTo = (next) => setSearch(next);
      return (
        <OrganizationModelsSection
          anchorWorkspaceId="workspace-a"
          organizationId="organization-a"
          organizationName="Acme"
          administrator={false}
          administeredWorkspaceIds={[]}
          workspace={search.workspace}
          account={search.account}
          view={search.view}
        />
      );
    }
    const mount = async () => {
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => root.render(<Section />));
      await flush();
      await flush();
      return { container, root };
    };
    try {
      // A regular member (no workspace admin) with connections:write: the
      // workspace opens, and Connect provider connects their own, in place.
      setAccess(["workspace:read", "connections:write"]);
      let view = await mount();
      try {
        expect(view.container.textContent).not.toContain("Only its workspace admins");
        const options = await pickScope(view.container);
        const option = (label: string) =>
          options.find((candidate) => candidate.textContent?.includes(label))!;
        expect(option("Design preview").getAttribute("aria-disabled")).not.toBe("true");
        // A workspace where they can't manage connections isn't offered.
        expect(options.some((candidate) => candidate.textContent?.includes("Finance"))).toBe(false);
        await act(async () => option("Design preview").click());
        await flush();
        await act(async () => button(view.container, /Connect provider/)!.click());
        await flush();
        expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
        await act(async () => navigateTo({ workspace: "workspace-a", view: "connect:codex" }));
        await flush();
        expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
        expect(view.container.textContent).toContain(OWN_NOTE);
        await act(async () => button(view.container, /Sign in with ChatGPT/)!.click());
        await flush();
        expect(client.codexConnectStart).toHaveBeenCalledWith("workspace-a", { scope: "user" });

        // Their Overview lists the workspace as a place for their own subscriptions.
        await act(async () => navigateTo({}));
        await flush();
        const row = rowsNamed(view.container, "Design preview").find((candidate) =>
          candidate.textContent?.includes("Your own subscriptions"),
        );
        expect(row).toBeDefined();
        expect(rowsNamed(view.container, "Finance")).toHaveLength(0);
        await act(async () => row!.querySelector<HTMLElement>("button, a")!.click());
        await flush();
        expect(lastNavigation?.search.workspace).toBe("workspace-a");
        expect(button(view.container, /Connect provider/)).toBeDefined();
      } finally {
        await cleanup(view);
      }

      // Without connections:write there, the workspace says who can open it.
      setAccess(["workspace:read"]);
      view = await mount();
      try {
        expect(view.container.textContent).toContain("Only its workspace admins");
        expect(button(view.container, /Connect provider/)).toBeUndefined();
      } finally {
        await cleanup(view);
      }

      // A member who can start chats there opens it for its custom models,
      // even without connections:write, as the server allows.
      setAccess(["workspace:read", "sessions:create"]);
      view = await mount();
      try {
        expect(view.container.textContent).not.toContain("Only its workspace admins");
        expect(button(view.container, /Connect provider/)).toBeUndefined();
        await act(async () => navigateTo({}));
        await flush();
        const row = rowsNamed(view.container, "Design preview")[0];
        expect(row?.textContent).toContain("Custom models");
        expect(row?.textContent).not.toContain("your own subscriptions");
      } finally {
        await cleanup(view);
      }
    } finally {
      context.workspaces = previous.workspaces;
      context.accessContext = previous.accessContext;
    }
  });

  test("a shared workspace's admin chooses Only me for Claude; Codex stays the workspace's", async () => {
    context.clientConfig.claudeSubscriptionEnabled = true;
    organizationWorkspaces = sharedAndPersonal;
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect:claude_subscription" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Claude subscription");
      expect(view.container.textContent).toContain("Everyone in this workspace");
      expect(view.container.textContent).toContain("Only me");
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      await act(async () => button(view.container, /Sign in with ChatGPT/)!.click());
      await flush();
      expect(client.codexConnectStart).toHaveBeenCalledWith("workspace-a");
    } finally {
      await cleanup(view);
    }
  });

  test("someone who can't change connections still can't add accounts", async () => {
    const view = await render(false);
    try {
      expect(button(view.container, /Connect provider/)).toBeUndefined();
      await act(async () => navigateTo({ view: "connect" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("You can't add accounts here");
    } finally {
      await cleanup(view);
    }
  });

  test("a workspace admin can still sign this workspace's account in again", async () => {
    accounts = {
      ...accounts,
      accounts: [codexAccount({ status: "needs_relogin" })],
    };
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect Codex");
    } finally {
      await cleanup(view);
    }
  });

  test("people who can't connect see the list read-only and who can add to it", async () => {
    const view = await render(false);
    try {
      const text = view.container.textContent ?? "";
      expect(button(view.container, "Connect provider")).toBeUndefined();
      expect(text).toContain("Only admins of this workspace or Acme can add accounts.");
      expect(client.requestJson).not.toHaveBeenCalledWith(
        "GET",
        "/v1/organizations/organization-a/codex/accounts",
      );
      expect(client.listOrganizationSuperGrokAccounts).not.toHaveBeenCalled();
      expect(client.getOrganizationModelProviderConnection).not.toHaveBeenCalled();
    } finally {
      await cleanup(view);
    }
  });

  test("an organization URL opened by someone else says who can open it", async () => {
    const view = await render(true);
    try {
      await act(async () => navigateTo({ account: "org:codex:org-1" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe(
        "Only organization owners and admins can open this",
      );
    } finally {
      await cleanup(view);
    }
  });

  test("owners and admins never get a separate connect-for-this-workspace page", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    const view = await render();
    try {
      // An old link to the workspace-only picker opens Connect provider.
      await act(async () => navigateTo({ view: "connect-workspace" }));
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      expect(view.container.textContent).toContain(
        "Connect it once for Acme, then choose who can use it.",
      );
      // Reached in context (Codex Apps, resets), the workspace's own Connect
      // Codex says what the account will be.
      await act(async () => navigateTo({ view: "connect:codex" }));
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain(
        "This account will belong to Design preview. Use it for Codex Apps or to redeem usage limit resets. Design preview's admins can also share it with other workspaces they manage.",
      );
      expect(text).toContain("Codex Apps");
      expect(text).not.toContain("Available in");
    } finally {
      await cleanup(view);
    }
  });

  test("Codex Apps says it needs an account owned by this workspace, with the way to connect one", async () => {
    organizationAdmin = true;
    routeOrganizationReads();
    accounts = {
      ...accounts,
      accounts: [codexAccount({ id: "org-1", label: "Company plan", source: "organization" })],
      activeAccountId: "org-1",
      source: { ...source, effectiveSource: "organization", workspaceAvailable: false },
      apps: {
        available: true,
        credentialId: null,
        version: 1,
        designatedAt: null,
        canDisable: true,
      },
    };
    const view = await render();
    try {
      expect(view.container.textContent).toContain(
        "Codex Apps need a ChatGPT account owned by this workspace.",
      );
      await act(async () => button(view.container, "Connect for this workspace")!.click());
      await flush();
      expect(lastNavigation?.search).toMatchObject({ view: "connect:codex" });
    } finally {
      await cleanup(view);
    }
  });

  test("in a Personal workspace an organization key step offers Personal workspaces, like any workspace", async () => {
    organizationAdmin = true;
    personalWorkspace = true;
    routeOrganizationReads();
    const view = await render();
    try {
      await act(async () => navigateTo({ view: "connect-org:openrouter" }));
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain("Available in");
      expect(text).toContain("Members can use it in their own Personal workspace");
      expect(text).not.toContain("To use a key in your Personal workspace,");
      const selected = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=choice-card]"),
      ].find((card) => card.textContent?.includes("Selected workspaces"))!;
      await act(async () => selected.click());
      await flush();
      // Opened from a Personal workspace, the Personal workspaces choice starts on.
      const personal = [
        ...view.container.querySelectorAll<HTMLElement>("[role=checkbox], input[type=checkbox]"),
      ].find((box) => box.closest("div")?.textContent?.includes("Personal workspaces"))!;
      expect(
        personal.getAttribute("aria-checked") === "true" ||
          (personal as HTMLInputElement).checked === true ||
          personal.getAttribute("data-state") === "checked",
      ).toBe(true);
    } finally {
      await cleanup(view);
    }
  });

  test("in a Personal workspace Connect provider connects keys for the organization, like any workspace", async () => {
    organizationAdmin = true;
    personalWorkspace = true;
    routeOrganizationReads();
    const view = await render();
    try {
      await act(async () => button(view.container, /Connect provider/)!.click());
      await flush();
      expect(view.container.querySelector("h1")?.textContent).toBe("Connect provider");
      for (const name of ["OpenRouter", "Vercel AI Gateway", "Opper", "Azure OpenAI"]) {
        const row = rowsNamed(view.container, name)[0]!;
        expect(row.textContent).not.toContain("For your Personal workspace");
        expect(row.textContent).not.toContain("Not used in Personal workspaces");
      }
      const openRouter = rowsNamed(view.container, "OpenRouter")[0]!;
      await act(async () => openRouter.querySelector<HTMLElement>("[data-row-action]")!.click());
      await flush();
      expect(lastNavigation?.search).toMatchObject({ view: "connect-org:openrouter" });
      expect(view.container.textContent).toContain("Available in");
    } finally {
      await cleanup(view);
    }
  });

  test("in a Personal workspace an organization key's page still offers a key of its own", async () => {
    organizationAdmin = true;
    personalWorkspace = true;
    routeOrganizationReads();
    client.getModelConnectionAccess.mockImplementation(async () => ({
      policy: openPolicy,
      workspaces: [],
      models: [],
      personalWorkspacesSupported: true,
    }));
    client.getOrganizationModelProviderConnection.mockImplementation(async (...args: unknown[]) =>
      args[1] === "openrouter" ? { status: "active", version: 1 } : null,
    );
    const view = await render();
    try {
      await act(async () => navigateTo({ account: "org:gateway:openrouter" }));
      await flush();
      const text = view.container.textContent ?? "";
      expect(text).toContain(
        "To pay with your own OpenRouter key, connect one just for your Personal workspace.",
      );
      expect(text).not.toContain("can't be used in Personal workspaces");
      await act(async () => button(view.container, "Connect for your Personal workspace")!.click());
      await flush();
      expect(lastNavigation?.search).toMatchObject({ view: "connect:openrouter" });
      expect(view.container.textContent).toContain(
        "This key will belong to your Personal workspace, so only you use it.",
      );
    } finally {
      await cleanup(view);
      client.getOrganizationModelProviderConnection.mockImplementation(async () => null);
    }
  });

  test("Organization > Models lists the accounts and every workspace, each opening its page", async () => {
    organizationAdmin = true;
    organizationList = true;
    // One list has every account once: the organization's, and Design preview's own.
    client.requestJson.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
        return {
          ...orgAccounts,
          accounts: [
            ...orgAccounts.accounts,
            codexAccount({
              id: "acct-1",
              label: "Team plan",
              source: "organization",
              reach: { ...everyone, ownerWorkspaceId: "workspace-a", everyWorkspace: false },
            }),
          ],
        };
      }
      if (method === "GET") throw new Error(`unexpected read ${path}`);
      return {};
    });
    organizationWorkspaces = [
      {
        id: "workspace-a",
        name: "Design preview",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
      {
        id: "workspace-b",
        name: "Finance ops",
        personal: false,
        canManage: false,
        savedDefaultModel: null,
      },
      {
        id: "workspace-me",
        name: "Personal workspace",
        personal: true,
        canManage: true,
        savedDefaultModel: null,
      },
    ];
    const view = await render();
    try {
      const text = view.container.textContent ?? "";
      // The organization's account, tagged by where it's available, and each
      // workspace's own account, tagged with its workspace.
      expect(text).toContain("Company plan");
      expect(text).toContain("Everyone in Acme");
      expect(text).toContain("Team plan");
      expect(text).toContain("Belongs to Design preview");
      expect(rowsNamed(view.container, "Team plan")).toHaveLength(1);
      expect(text).toContain("2 accounts");
      // Who each account reaches comes with the list: no read per account,
      // and no shared workspace's accounts are read again.
      expect(client.getModelConnectionAccess).not.toHaveBeenCalled();
      // (The page's own read of the workspace it's open in is the only one.)
      expect(
        (client.listSuperGrokAccounts.mock.calls as unknown[][]).filter(
          ([id]) => id === "workspace-a",
        ),
      ).toHaveLength(1);
      expect(button(view.container, /Connect provider/)).toBeDefined();
      // The Defaults scope lists only workspaces that change something.
      expect(text).toContain("Workspaces with their own settings");
      expect(text).toContain("Every workspace uses the defaults.");
      // Every workspace is in "Models for"; one this person can't change says who can.
      const options = await pickScope(view.container);
      const labels = options.map((option) => option.textContent ?? "");
      expect(labels[0]).toStartWith("Defaults");
      const finance = options.find((option) => option.textContent?.includes("Finance ops"))!;
      expect(finance.getAttribute("aria-disabled")).toBe("true");
      expect(finance.textContent).toContain("Only its workspace admins can change its models.");
      expect(labels.some((label) => label.includes("Your Personal workspace"))).toBe(true);
      await act(async () =>
        options.find((option) => option.textContent?.includes("Design preview"))!.click(),
      );
      expect(lastNavigation?.to).toBe("/workspaces/$workspaceId/organization");
      expect(lastNavigation?.search).toEqual({ section: "models", workspace: "workspace-a" });
    } finally {
      await cleanup(view);
    }
  });

  test("SUB-SET-07 each account has one owner: a workspace's own opens on that workspace's page", async () => {
    organizationAdmin = true;
    organizationList = true;
    client.requestJson.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
        return {
          ...orgAccounts,
          accounts: [
            codexAccount({
              id: "acct-r",
              label: "Research plan",
              source: "organization",
              weekly: cachedWindow,
              reach: { ...everyone, ownerWorkspaceId: "workspace-b", everyWorkspace: false },
            }),
            codexAccount({
              id: "acct-p",
              label: "People plan",
              source: "organization",
              reach: { ...everyone, everyWorkspace: false, people: 2 },
            }),
            codexAccount({
              id: "acct-w",
              label: "Two places plan",
              source: "organization",
              reach: {
                ...everyone,
                everyWorkspace: false,
                personalWorkspaces: false,
                workspaceIds: ["workspace-a"],
              },
            }),
          ],
        };
      }
      if (method === "GET") throw new Error(`unexpected read ${path}`);
      return {};
    });
    organizationWorkspaces = [
      {
        id: "workspace-a",
        name: "Design",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
      {
        id: "workspace-b",
        name: "Research",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
    ];
    const view = await render();
    try {
      expect(rowsNamed(view.container, "Research plan")[0]!.textContent).toContain(
        "Belongs to Research",
      );
      // A workspace's own account shows its stored reading: the organization
      // route never reads its credential live (that would only say
      // "Usage unavailable").
      expect(rowsNamed(view.container, "Research plan")[0]!.textContent).toContain("10% left");
      expect(rowsNamed(view.container, "Research plan")[0]!.textContent).not.toContain(
        "Usage unavailable",
      );
      expect(
        (client.requestJson.mock.calls as unknown[][]).some(
          ([, path]) => path === "/v1/organizations/organization-a/codex/accounts/acct-r/overview",
        ),
      ).toBe(false);
      expect(rowsNamed(view.container, "People plan")[0]!.textContent).toContain("2 people");
      expect(rowsNamed(view.container, "Two places plan")[0]!.textContent).toContain("Design only");
      lastNavigation = null;
      await act(async () =>
        rowsNamed(view.container, "Research plan")[0]!
          .querySelector<HTMLElement>("[data-row-action]")!
          .click(),
      );
      const opened = lastNavigation as { search: Record<string, unknown> } | null;
      expect(opened?.search).toMatchObject({ workspace: "workspace-b" });
    } finally {
      await cleanup(view);
    }
  });

  test("many accounts: the heading counts them, and ones turned off fold away", async () => {
    organizationAdmin = true;
    organizationList = true;
    const many = Array.from({ length: 6 }, (_, index) =>
      codexAccount({
        id: `acct-${index}`,
        label: `Plan ${index}`,
        source: "organization",
        allocatorEnabled: index < 3,
        status: index === 0 ? "needs_relogin" : "active",
        reach: everyone,
      }),
    );
    client.requestJson.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
        return { ...orgAccounts, accounts: many, activeAccountId: "acct-1" };
      }
      if (method === "GET") throw new Error(`unexpected read ${path}`);
      return {};
    });
    const view = await render();
    try {
      const text = () => view.container.textContent ?? "";
      expect(text()).toContain("6 accounts");
      expect(text()).toContain("2 on");
      expect(text()).toContain("1 needs reconnecting");
      // The one needing reconnecting stays in view; the three turned off fold away.
      expect(rowsNamed(view.container, "Plan 0")).toHaveLength(1);
      expect(rowsNamed(view.container, "Plan 4")).toHaveLength(0);
      const show = button(view.container, "Show 3 turned off")!;
      expect(show.getAttribute("aria-expanded")).toBe("false");
      await act(async () => show.click());
      expect(rowsNamed(view.container, "Plan 4")).toHaveLength(1);
      expect(button(view.container, "Hide turned off")).toBeDefined();
    } finally {
      await cleanup(view);
    }
  });

  test("an organization without accounts says to connect one, then choose who can use it", async () => {
    organizationAdmin = true;
    organizationList = true;
    accounts = { ...accounts, accounts: [], activeAccountId: null };
    client.requestJson.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path === "/v1/organizations/organization-a/codex/accounts") {
        return { ...orgAccounts, accounts: [], activeAccountId: null };
      }
      if (method === "GET") throw new Error(`unexpected read ${path}`);
      return {};
    });
    organizationWorkspaces = [
      {
        id: "workspace-a",
        name: "Design preview",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
    ];
    const view = await render();
    try {
      const empty = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=empty-state]"),
      ].find((node) => node.textContent?.includes("No model providers connected"));
      expect(empty).toBeDefined();
      expect(empty!.textContent).toContain(
        "Connect a subscription or an API key, then choose who can use it.",
      );
      expect(button(view.container, /Connect provider/)).toBeDefined();
    } finally {
      await cleanup(view);
    }
  });

  // Design 5.4: an account a shared workspace connected is also an organization account.
  test("a workspace admin sees their workspaces and what they use, read-only", async () => {
    organizationList = true;
    context.clientConfig.claudeSubscriptionEnabled = true;
    client.listClaudeSubscriptionAccounts.mockImplementation(async () => ({
      accounts: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          scope: "organization",
          subject: "fixture-account",
          email: "team@example.test",
          label: "Claude subscription",
          plan: "claude_max",
          status: "active",
          active: true,
          allocatorEnabled: true,
          allocatorVersion: 1,
          version: 1,
          expiresAt: null,
          lastRefreshAt: null,
          lastError: null,
          usage: {
            connected: true,
            credentialVersion: 1,
            windows: [
              {
                id: "seven_day",
                usedPercent: 30,
                resetsAt: "2099-10-03T22:00:00Z",
                status: "allowed",
                observedAt: "2026-09-30T14:00:00Z",
              },
            ],
            observedAt: "2026-09-30T14:00:00Z",
            source: "response_headers",
            refreshStatus: "not_checked",
            refreshCheckedAt: null,
          },
        },
      ],
      activeAccountId: "22222222-2222-4222-8222-222222222222",
      source: "organization",
      settings: { rotationEnabled: true, rotationStrategy: "sharded", activeCredentialId: null },
    }));
    organizationWorkspaces = [
      {
        id: "workspace-a",
        name: "Design preview",
        personal: false,
        canManage: true,
        savedDefaultModel: null,
      },
    ];
    const view = await render();
    try {
      const text = view.container.textContent ?? "";
      expect(text).toContain("Team plan");
      // The organization's Claude account shows its usage, like its Codex one.
      const claudeRow = [
        ...view.container.querySelectorAll<HTMLElement>("[data-slot=list-row]"),
      ].find((row) => row.textContent?.includes("team@example.test"))!;
      expect(claudeRow.textContent).toContain("70%");
      expect(text).toContain(
        "To connect your own subscription, pick one of your workspaces above. Only organization owners and admins connect providers for everyone.",
      );
      expect(button(view.container, /Connect provider/)).toBeUndefined();
      // The organization's own accounts are never read for them.
      expect(client.requestJson).not.toHaveBeenCalledWith(
        "GET",
        "/v1/organizations/organization-a/codex/accounts",
      );
    } finally {
      await cleanup(view);
    }
  });

  test("a workspace's model page goes back to the defaults through Models for", async () => {
    const view = await render();
    try {
      expect(view.container.querySelector("[role=combobox]")?.textContent).toContain(
        "Design preview",
      );
      await act(async () => {
        await pickScope(view.container).then((options) => options[0]!.click());
      });
      expect(lastNavigation?.search).toEqual({ section: "models" });
    } finally {
      await cleanup(view);
    }
  });
});
