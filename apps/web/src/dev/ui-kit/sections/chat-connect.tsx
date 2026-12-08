import { useState, type ReactNode } from "react";
import { CapabilityCatalogItem } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import { AppContext } from "@opengeni/react/app/app-context";
import { AppHostProvider, type AppHost } from "@opengeni/react/app/lib/app-host";
import { SessionCapabilityCard } from "@opengeni/react/app/components/capabilities/session-capability-card";
import { ThisComputerCard } from "@opengeni/react/this-computer";
import {
  McpConnectionCard,
  SessionIntegrationCapabilityCard,
  type AuthNeededItem,
} from "@opengeni/react";

import { KitSection, StateCell, StatesGrid } from "../kit";
import { ChatFrame, lead, showPart } from "./chat-shared";

/* ----------------------------------------------------------------------------
   Connect and setup cards: what the person sees in chat when the agent needs
   an account, a key, a custom server or GitHub before it can carry on. The
   real console card renders against a fake workspace catalog.
   -------------------------------------------------------------------------- */

const CATALOG = [
  CapabilityCatalogItem.parse({
    id: "mcp:linear",
    kind: "mcp",
    source: "public_registry",
    name: "Linear",
    description: "Read and update issues, projects and cycles in Linear.",
    providerDomain: "linear.app",
    mcpUrl: "https://mcp.linear.app/mcp",
    authKind: "oauth2",
    runtime: { available: true, mcpServerId: "linear" },
  }),
  CapabilityCatalogItem.parse({
    id: "mcp:acme-crm",
    kind: "mcp",
    source: "manual",
    name: "Acme CRM",
    description: "Look up customers, deals and notes in Acme CRM.",
    providerDomain: "acme.example.com",
    mcpUrl: "https://acme.example.com/mcp",
    authKind: "api_key",
    runtime: { available: true, mcpServerId: "acme-crm" },
  }),
  // A server added by hand whose site icon is a one-colour mark: Opengeni's
  // own (black on transparent). It must stay visible in both themes.
  CapabilityCatalogItem.parse({
    id: "mcp:opengeni-production",
    kind: "mcp",
    source: "manual",
    name: "Opengeni Production",
    description: "Work in the Opengeni Production organization.",
    providerDomain: "app.opengeni.ai",
    mcpUrl: "https://app.opengeni.ai/v1/workspaces/00000000-0000-4000-8000-000000000001/mcp",
    authKind: "oauth2",
    metadata: {
      // The kit has no image proxy, so it serves the same icon itself.
      originalLogoUrl:
        typeof window === "undefined"
          ? "https://app.opengeni.ai/favicon.ico"
          : new URL("/favicon.ico", window.location.origin).href,
    },
    runtime: { available: true, mcpServerId: "opengeni-production" },
  }),
];

/** The environment the Microsoft Dynamics card adds when the person presses Connect. */
const DYNAMICS = CapabilityCatalogItem.parse({
  id: "mcp:microsoft-dynamics-kit",
  kind: "mcp",
  source: "manual",
  name: "Microsoft Dynamics",
  // As createCatalogItem stores an environment the person connects.
  providerDomain: "contoso.crm4.dynamics.com",
  endpointUrl: "https://contoso.crm4.dynamics.com/api/mcp",
  mcpUrl: "https://contoso.crm4.dynamics.com/api/mcp",
  authKind: "oauth2",
  metadata: { defaultConnectionOwnership: "personal", mcpServerId: "microsoft-dynamics-kit" },
  runtime: { available: true, mcpServerId: "microsoft-dynamics-kit" },
});
const added: CapabilityCatalogItem[] = [];

/** Every unknown list call resolves to an empty list that also has empty pages. */
function emptyList(): unknown {
  return Object.assign([], { items: [], definitions: [], integrations: [], machines: [] });
}

/** The marketplace plugin the plugin card offers: two Skills and an MCP server. */
const PLUGIN = {
  id: "anthropic:sentry",
  provider: "anthropic",
  name: "sentry",
  displayName: "Sentry",
  description: "Find, triage and explain production errors from Sentry.",
  category: "Monitoring",
  sourceUrl: "https://github.com/example/plugins/tree/main/sentry",
  logoUrl: null,
  author: { name: "Sentry" },
  skills: [
    {
      name: "triage-errors",
      description: "Group the newest errors and say which one to fix first.",
      sourceUrl: "https://github.com/example/plugins/tree/main/sentry/skills/triage-errors",
    },
    {
      name: "explain-issue",
      description: "Explain one Sentry issue with its stack trace and recent changes.",
      sourceUrl: "https://github.com/example/plugins/tree/main/sentry/skills/explain-issue",
    },
  ],
  mcpServers: [
    {
      name: "sentry",
      transport: "http",
      endpoint: "https://mcp.sentry.dev/mcp",
      requiresConfiguration: false,
    },
  ],
};

const client = new Proxy(
  {
    catalogAssetUrl: () => null,
    connectTransport: () => ({}),
    listCapabilities: async () => ({
      items: [...CATALOG, ...added].map((item) => ({ ...item, enabled: false })),
    }),
    createCapability: async () => {
      if (!added.includes(DYNAMICS)) added.push(DYNAMICS);
      return DYNAMICS;
    },
    discoverPlugins: async () => ({ items: [PLUGIN], nextCursor: null }),
    listInstalledPlugins: async () => ({ plugins: [] }),
    previewPlugin: async () => {
      throw new Error("The UI kit doesn't install plugins.");
    },
    inspectMcpAuthentication: async () => ({ kind: "none" }),
    getGitHubApp: async () => ({
      status: "unbound",
      configured: true,
      linkUrl: "https://example.com/github/connect",
    }),
    getSession: async () => ({
      id: "session-kit",
      workspaceId: "ws-kit",
      tenancy: { visibility: "workspace", authorityEpoch: 1 },
      tools: [],
      toolPolicy: { mode: "explicit" },
      firstPartyMcpTools: [],
      toolPolicyVersion: 1,
    }),
    updateSessionToolPolicy: async () => ({ firstPartyMcpTools: [] }),
  } as Record<string, unknown>,
  {
    get(target, key) {
      if (typeof key !== "string") return undefined;
      if (key in target) return target[key];
      if (key === "then") return undefined;
      return async () => emptyList();
    },
  },
);

const context = new Proxy(
  {
    client,
    workspaceCapabilityCatalog: [...CATALOG, DYNAMICS],
    githubStatus: { status: "unbound" },
    githubRepos: [],
    githubCatalogReady: true,
    githubStatusFailed: false,
    repoBusy: false,
    personalGitHubBusy: false,
    personalGitHubStatus: { enabled: true, connection: null, reviewUrl: null },
    personalGitHubSelection: null,
    workspaces: [],
    accessContext: {
      subjectId: "kit-person",
      workspaceGrants: [
        {
          workspaceId: "ws-kit",
          permissions: [
            "connections:read",
            "connections:write",
            "capabilities:manage",
            "sessions:read",
            "sessions:control",
          ],
        },
      ],
    },
    captureWorkspaceInvocation: () => ({ revision: 1 }),
  } as Record<string, unknown>,
  {
    get(target, key) {
      if (typeof key !== "string") return undefined;
      if (key in target) return target[key];
      return async () => {};
    },
  },
);

function notice(id: string, extra: Partial<AuthNeededItem>): AuthNeededItem {
  return {
    kind: "auth-needed",
    id,
    turnId: "turn-kit",
    serverId: "opengeni",
    providerDomain: "example.com",
    connectionId: null,
    reason: "missing_connection",
    scopes: [],
    resource: null,
    toolName: null,
    authorizationUrl: null,
    occurredAt: "2026-10-26T10:00:00.000Z",
    ...extra,
  } as AuthNeededItem;
}

function capability(
  id: string,
  name: string,
  kind: "mcp" | "api" | "plugin",
  rationale: string,
): AuthNeededItem["capability"] {
  return {
    id,
    name,
    kind,
    source: "manual",
    action: "connect",
    rationale,
    requiredVariables: [],
  } as unknown as AuthNeededItem["capability"];
}

const CARDS: Record<string, { label: string; item: AuthNeededItem; ask: [string, string] }> = {
  oauth: {
    label: "Sign-in connector (Linear)",
    item: notice("linear", {
      providerDomain: "linear.app",
      capability: capability(
        "mcp:linear",
        "Linear",
        "mcp",
        "Connect Linear so I can file the three bugs from this thread.",
      ),
    }),
    ask: [
      "File the bugs from this thread in Linear.",
      "I need access to Linear first. Connect it below and I'll carry on.",
    ],
  },
  apiKey: {
    label: "API-key connector",
    item: notice("acme", {
      providerDomain: "acme.example.com",
      capability: capability(
        "mcp:acme-crm",
        "Acme CRM",
        "mcp",
        "Add your Acme CRM key so I can look up the customer's open deals.",
      ),
    }),
    ask: [
      "What deals does Northwind have open?",
      "Acme CRM isn't connected yet. Add a key below and I'll look it up.",
    ],
  },
  oneColourLogo: {
    label: "Server with a one-colour logo (Opengeni)",
    item: notice("opengeni-production", {
      providerDomain: "app.opengeni.ai",
      capability: capability(
        "mcp:opengeni-production",
        "Opengeni Production",
        "mcp",
        "Connect Opengeni Production so I can check the release there.",
      ),
    }),
    ask: [
      "Check the release in production.",
      "Once it's connected, I can work in Opengeni Production.",
    ],
  },
  custom: {
    label: "Custom server the agent found",
    item: notice("custom", {
      providerDomain: "tools.example.com",
      setupRequest: {
        name: "Example Tools",
        endpointUrl: "https://tools.example.com/mcp",
        rationale: "The Example Tools docs list this server for reading build status.",
      },
    } as Partial<AuthNeededItem>),
    ask: [
      "Can you check our build status in Example Tools?",
      "Example Tools has an MCP server. Add it below and I'll check the builds.",
    ],
  },
  dynamics: {
    label: "Microsoft Dynamics environment",
    item: notice("dynamics", {
      providerDomain: "contoso.crm4.dynamics.com",
      setupRequest: {
        name: "Microsoft Dynamics",
        endpointUrl: "https://contoso.crm4.dynamics.com/api/mcp",
        rationale:
          "Connect your Dynamics 365 environment so I can look up your open opportunities.",
      },
    } as Partial<AuthNeededItem>),
    ask: [
      "Which of my Dynamics opportunities close this month?",
      "Connect your Dynamics environment below and I'll look them up.",
    ],
  },
  github: {
    label: "GitHub",
    item: notice("github", {
      providerDomain: "github.com",
      capability: capability(
        "api:github-app",
        "GitHub",
        "api",
        "Connect GitHub so I can open the pull request.",
      ),
    }),
    ask: ["Open a PR with the fix.", "I need GitHub access for this repository. Connect it below."],
  },
  personalGitHub: {
    label: "Your GitHub (not connected)",
    item: notice("github-personal", {
      providerDomain: "github.com",
      capability: capability(
        "api:github-personal",
        "Your GitHub",
        "api",
        "Connect your GitHub so the pull request opens under your name.",
      ),
    }),
    ask: [
      "Open the PR as me.",
      "Connect your GitHub below, then choose the repos I may use as you.",
    ],
  },
  plugin: {
    label: "Plugin (Skills and an MCP server)",
    item: notice("plugin", {
      providerDomain: "sentry.io",
      capability: capability(
        "plugin:marketplace/anthropic/sentry",
        "Sentry",
        "plugin",
        "Install the Sentry plugin so I can triage this morning's errors.",
      ),
    }),
    ask: [
      "Set yourself up to triage our Sentry errors.",
      "There's a Sentry plugin with triage Skills and its MCP server. Install it below.",
    ],
  },
};

function Card({ item }: { item: AuthNeededItem }) {
  return (
    <SessionCapabilityCard
      item={item}
      workspaceId="ws-kit"
      sessionId="session-kit"
      visibility="workspace"
      resources={[]}
      sendContext={() => ({}) as never}
    />
  );
}

function Provider({ children }: { children: ReactNode }) {
  return <AppContext.Provider value={context as never}>{children}</AppContext.Provider>;
}

/* ----------------------------------------------------------------------------
   Live sign-in steps: a reviewed integration's card against a fake Connect
   backend. Press Connect to see the card wait for its sign-in window, then
   Cancel or Reopen window. "fails" reports an error on its first poll;
   "code" asks the person to enter a code on the provider's page.
   -------------------------------------------------------------------------- */

function signInClient(definitionId: string, mode: "waits" | "fails" | "code") {
  let revision = 0;
  let current: Record<string, unknown> | null = null;
  const attempt = (overrides: Record<string, unknown>) => {
    revision += 1;
    current = {
      id: `attempt-${definitionId}`,
      workspaceId: "ws-kit",
      providerId: definitionId,
      ownership: "personal",
      revision,
      state: "requires_user_action",
      nextAction: { type: "none" },
      credentialsCommitted: false,
      integrationInstalled: false,
      completionRequirement: "integration",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      ...overrides,
    };
    return structuredClone(current);
  };
  const transport = {
    catalog: async () => [
      {
        id: definitionId,
        label: definitionId,
        family: "microsoft",
        readiness: "available",
        ownership: ["personal"],
        setup: ["oauth"],
      },
    ],
    accounts: async () => [],
    pending: async () => [],
    begin: async () =>
      attempt({
        nextAction:
          mode === "code"
            ? {
                type: "wait",
                userCode: "WDJB-MJHT",
                verificationUrl: "https://login.example.com/device",
                pollAfterMs: 5000,
              }
            : { type: "authorize", url: "https://login.example.com/authorize?state=kit" },
      }),
    recover: async () => structuredClone(current),
    get: async () => {
      if (mode === "fails") throw new Error("kit: sign-in failed");
      return structuredClone(current);
    },
    advance: async () => structuredClone(current),
    cancel: async () => attempt({ state: "cancelled", nextAction: { type: "none" } }),
    disconnect: async () => {},
  };
  return {
    connectTransport: () => transport,
    listApiIntegrations: async () => ({ integrations: [] }),
    getSession: async () => ({ id: "session-kit", tools: [], toolPolicy: { mode: "default" } }),
    updateSessionToolPolicy: async () => ({}),
    continueAfterCapabilitySetup: async () => ({ outcome: "queued", updateId: "kit" }),
  };
}

const SIGN_IN: {
  label: string;
  definitionId: string;
  name: string;
  mode: "waits" | "fails" | "code";
  rationale: string;
}[] = [
  {
    label: "Waiting for sign-in (press Connect)",
    definitionId: "microsoft-outlook-mail",
    name: "Outlook Mail",
    mode: "waits",
    rationale: "Saving the draft to your Outlook needs your mailbox.",
  },
  {
    label: "Cancelled (press Connect, then Cancel)",
    definitionId: "microsoft-outlook-calendar",
    name: "Outlook Calendar",
    mode: "waits",
    rationale: "Booking the review meeting needs your Outlook calendar.",
  },
  {
    label: "Sign-in could not continue (press Connect)",
    definitionId: "microsoft-onedrive",
    name: "OneDrive",
    mode: "fails",
    rationale: "Opening the quarterly report needs your OneDrive.",
  },
  {
    label: "Enter a code on the provider's page (press Connect)",
    definitionId: "microsoft-teams",
    name: "Microsoft Teams",
    mode: "code",
    rationale: "Posting the summary needs your Teams account.",
  },
];

function SignInCard({ entry }: { entry: (typeof SIGN_IN)[number] }) {
  const [fake] = useState(() => signInClient(entry.definitionId, entry.mode));
  return (
    <SessionIntegrationCapabilityCard
      client={fake as never}
      workspaceId="ws-kit"
      sessionId="session-kit"
      capabilityId={`api:integration:${entry.definitionId}`}
      name={entry.name}
      rationale={entry.rationale}
      returnUrl="https://app.example.com/chat"
    />
  );
}

/* ----------------------------------------------------------------------------
   Microsoft Dynamics journey: the environment's connect dialog against a fake
   Connect backend, in each state the person can meet. The approval states
   recover the attempt Microsoft ended, as the card does after a reload.
   -------------------------------------------------------------------------- */

const DYNAMICS_APPROVAL_URL =
  "https://login.microsoftonline.com/organizations/v2.0/adminconsent?client_id=2b52f1a0-3c32-4103-a554-e6e3f3d483ff&scope=https%3A%2F%2Fcontoso.crm4.dynamics.com%2Fuser_impersonation&redirect_uri=https%3A%2F%2Fapp.opengeni.ai%2Fv1%2Fintegrations%2Foauth%2Fcallback&state=microsoft_admin_consent";

/** "live" runs the real sign-in path: the window opens and Microsoft refuses. */
type DynamicsState = "ready" | "required" | "possible" | "connected" | "live";

function dynamicsClient(state: DynamicsState) {
  const ended =
    state === "required"
      ? {
          state: "failed",
          error: {
            code: "admin_consent_required",
            message: `Your organization requires a Microsoft administrator to approve this app first. Send your administrator this approval link: ${DYNAMICS_APPROVAL_URL} After they approve, connect again.`,
            retryable: true,
          },
        }
      : {
          state: "cancelled",
          error: {
            code: "provider_denied",
            message: `Microsoft did not grant access. If Microsoft said your organization needs an administrator to approve this app, send your administrator this approval link: ${DYNAMICS_APPROVAL_URL} After they approve, connect again.`,
            retryable: true,
          },
        };
  const attempt = {
    id: `attempt-dynamics-${state}`,
    workspaceId: "ws-kit",
    providerId: "mcp-oauth",
    ownership: "personal",
    revision: 3,
    nextAction: { type: "none" },
    credentialsCommitted: false,
    integrationInstalled: false,
    completionRequirement: "credential",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ...ended,
  };
  const connected = state === "connected";
  // The attempt sign-in starts, before Microsoft answers.
  const started = {
    ...attempt,
    revision: 1,
    state: "requires_user_action",
    nextAction: {
      type: "authorize",
      url: "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?client_id=2b52f1a0-3c32-4103-a554-e6e3f3d483ff",
    },
  };
  delete (started as { error?: unknown }).error;
  const transport = new Proxy(
    {
      recover: async () => structuredClone(attempt),
      get: async () => structuredClone(attempt),
      ...(state === "live"
        ? {
            begin: async () => structuredClone(started),
            advance: async () => structuredClone(started),
          }
        : {}),
    },
    {
      get(target, key) {
        if (typeof key !== "string") return undefined;
        if (key in target) return (target as Record<string, unknown>)[key];
        return async () => [];
      },
    },
  );
  const account = {
    id: "connection-dynamics-kit",
    subjectId: "kit-person",
    kind: "oauth2",
    status: "active",
    providerDomain: "contoso.crm4.dynamics.com",
    metadata: { mcpUrl: DYNAMICS.mcpUrl, accountLabel: "maya@contoso.com" },
  };
  return new Proxy(
    {
      connectTransport: () => transport,
      listCapabilities: async () => ({
        items: [
          connected
            ? {
                ...DYNAMICS,
                enabled: true,
                connectionRef: {
                  providerDomain: "contoso.crm4.dynamics.com",
                  kind: "oauth2",
                  subjectScope: "subject",
                },
              }
            : { ...DYNAMICS, enabled: false },
        ],
      }),
      listOwnConnectionAccounts: async () => (connected ? [account] : []),
      listConnections: async () => (connected ? [account] : []),
      getSession: async () => ({
        id: "session-kit",
        tools: [],
        toolPolicy: { mode: "explicit" },
      }),
    } as Record<string, unknown>,
    {
      get(target, key) {
        if (typeof key !== "string") return undefined;
        if (key in target) return target[key];
        if (key === "then") return undefined;
        return async () => emptyList();
      },
    },
  );
}

function DynamicsDialog({ state }: { state: DynamicsState }) {
  const [fake] = useState(() => {
    const key = `opengeni:session-connect:ws-kit:session-kit:${DYNAMICS.id}`;
    try {
      if (state === "required" || state === "possible")
        sessionStorage.setItem(key, `attempt-dynamics-${state}`);
      else sessionStorage.removeItem(key);
    } catch {
      /* Preview only. */
    }
    return dynamicsClient(state);
  });
  return (
    <McpConnectionCard
      client={fake as never}
      workspaceId="ws-kit"
      sessionId="session-kit"
      capabilityId={DYNAMICS.id}
      name="Microsoft Dynamics"
      rationale="Connect your Dynamics 365 environment so I can look up your open opportunities."
      returnUrl="https://app.example.com/chat"
      dialogOnly
    />
  );
}

const DYNAMICS_STATES: { label: string; state: DynamicsState }[] = [
  { label: "Sign in (after Connect)", state: "ready" },
  { label: "Back from Microsoft's \u201cNeed admin approval\u201d page", state: "possible" },
  { label: "Microsoft says only an admin can approve", state: "required" },
  { label: "Connected", state: "connected" },
  { label: "Live: press Connect; Microsoft refuses in the window", state: "live" },
];

/* ----------------------------------------------------------------------------
   Admin step-up: the account is connected, but turning the integration on
   here needs the admin to confirm it's them with a passkey. "app" uses this
   app's own step-up dialog; "embedded" is a host without one, so the card
   opens Opengeni's page for it. Press Connect, then the card's next action.
   -------------------------------------------------------------------------- */

function stepUpClient(passkeyRegistered: boolean) {
  let committed = false;
  const off = {
    id: "mcp:kit-team-tools",
    kind: "mcp",
    authKind: "oauth2",
    name: "Team tools",
    enabled: false,
    mcpUrl: "https://tools.example.com/mcp",
    providerDomain: "tools.example.com",
    connectionRef: null,
  };
  const account = {
    id: "kit-own-account",
    providerDomain: "tools.example.com",
    kind: "oauth2",
    status: "active",
    subjectId: "user:kit",
    metadata: { mcpUrl: off.mcpUrl, accountLabel: "maya@example.com" },
    version: 1,
  };
  const attempt = {
    id: "kit-step-up-attempt",
    workspaceId: "ws-kit",
    providerId: "mcp-oauth",
    ownership: "personal",
    revision: 1,
    state: "credential_input",
    credentialsCommitted: false,
    integrationInstalled: false,
    completionRequirement: "connection",
    nextAction: { type: "credentials", fields: [] },
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
  const transport = new Proxy(
    {
      begin: async () => structuredClone(attempt),
      advance: async () => {
        committed = true;
        return {
          ...attempt,
          revision: 2,
          state: "complete",
          credentialsCommitted: true,
          nextAction: { type: "none" },
          account: {
            id: account.id,
            providerId: "mcp-oauth",
            ownership: "personal",
            status: "connected",
            label: "Team tools",
            version: 1,
          },
        };
      },
    },
    {
      get(target, key) {
        if (typeof key !== "string") return undefined;
        if (key in target) return (target as Record<string, unknown>)[key];
        return async () => [];
      },
    },
  );
  return new Proxy(
    {
      connectTransport: () => transport,
      listCapabilities: async () => ({ items: [off] }),
      listConnections: async () => (committed ? [account] : []),
      listOwnConnectionAccounts: async () => (committed ? [account] : []),
      getSession: async () => ({ id: "session-kit", tools: [], toolPolicy: { mode: "explicit" } }),
      enableCapability: async () => {
        throw new OpenGeniApiError(
          403,
          JSON.stringify({
            error: {
              message: "Confirm it's you with your passkey to change who has access.",
              details: { code: "ADMIN_PASSKEY_STEP_UP_REQUIRED", passkeyRegistered },
            },
          }),
          { mutation: true },
        );
      },
    } as Record<string, unknown>,
    {
      get(target, key) {
        if (typeof key !== "string") return undefined;
        if (key in target) return target[key];
        if (key === "then") return undefined;
        return async () => emptyList();
      },
    },
  );
}

const EMBEDDED_HOST = {
  navigation: {
    page: { open: (path: string) => window.open(path, "_blank", "noopener") },
  },
} as unknown as AppHost;

function StepUpCard({ embedded, passkey }: { embedded: boolean; passkey: boolean }) {
  const [fake] = useState(() => stepUpClient(passkey));
  const card = (
    <McpConnectionCard
      client={fake as never}
      workspaceId="ws-kit"
      sessionId="session-kit"
      capabilityId="mcp:kit-team-tools"
      name="Team tools"
      rationale="Looking up the release needs Team tools turned on here."
      returnUrl="https://app.example.com/chat"
      personalOnly
    />
  );
  return embedded ? <AppHostProvider host={EMBEDDED_HOST}>{card}</AppHostProvider> : card;
}

const STEP_UP_STATES: { label: string; embedded: boolean; passkey: boolean }[] = [
  { label: "In this app, has a passkey (press Connect)", embedded: false, passkey: true },
  { label: "In this app, no passkey yet (press Connect)", embedded: false, passkey: false },
  { label: "Embedded, has a passkey (press Connect)", embedded: true, passkey: true },
];

export default function ChatConnectSection() {
  const oauth = CARDS.oauth!;
  const dynamics = CARDS.dynamics!;
  return (
    <Provider>
      <KitSection sectionKey="chat-connect">
        {showPart("chat") ? (
          <StatesGrid title="In a chat" columns={1}>
            <StateCell label={oauth.label} align="stretch">
              <ChatFrame events={lead(...oauth.ask)} status="idle" height={520}>
                <Card item={oauth.item} />
              </ChatFrame>
            </StateCell>
            <StateCell label={dynamics.label} align="stretch">
              <ChatFrame events={lead(...dynamics.ask)} status="idle" height={520}>
                <Card item={dynamics.item} />
              </ChatFrame>
            </StateCell>
          </StatesGrid>
        ) : null}
        {showPart("dynamics") ? (
          <StatesGrid title="Microsoft Dynamics" columns={1}>
            <StateCell label="The agent asks for the environment" align="stretch">
              <ChatFrame
                events={lead(
                  "Connect Microsoft Dynamics.",
                  "What's the web address you open Dynamics at? Open Dynamics and copy it from your browser's address bar; it looks like https://contoso.crm4.dynamics.com.",
                )}
                status="idle"
                height={260}
              />
            </StateCell>
            <StateCell label={dynamics.label} align="stretch">
              <ChatFrame events={lead(...dynamics.ask)} status="idle" height={420}>
                <Card item={dynamics.item} />
              </ChatFrame>
            </StateCell>
            {/* One dialog at a time: add &dialog=ready|possible|required|connected|live. */}
            {DYNAMICS_STATES.filter(
              (entry) =>
                typeof window !== "undefined" &&
                new URLSearchParams(window.location.search).get("dialog") === entry.state,
            ).map((entry) => (
              <StateCell key={entry.state} label={entry.label} align="stretch">
                <DynamicsDialog state={entry.state} />
              </StateCell>
            ))}
          </StatesGrid>
        ) : null}
        {showPart("signin") ? (
          <StatesGrid title="Sign-in steps" columns={1}>
            {SIGN_IN.map((entry) => (
              <StateCell key={entry.definitionId} label={entry.label} align="stretch">
                <SignInCard entry={entry} />
              </StateCell>
            ))}
          </StatesGrid>
        ) : null}
        {showPart("stepup") ? (
          <StatesGrid title="Admin step-up" columns={1}>
            {STEP_UP_STATES.map((entry) => (
              <StateCell key={entry.label} label={entry.label} align="stretch">
                <StepUpCard embedded={entry.embedded} passkey={entry.passkey} />
              </StateCell>
            ))}
          </StatesGrid>
        ) : null}
        {showPart("kinds") ? (
          <StatesGrid title="Kinds" columns={2}>
            {Object.entries(CARDS).map(([key, card]) => (
              <StateCell key={key} label={card.label} align="stretch">
                <Card item={card.item} />
              </StateCell>
            ))}
            <StateCell label="This computer (web, app not installed)" align="stretch">
              <ThisComputerCard
                rationale="Let me use your computer so I can open the spreadsheet in Excel."
                productName="Opengeni"
                machines={[]}
                downloadUrl="#download"
              />
            </StateCell>
          </StatesGrid>
        ) : null}
      </KitSection>
    </Provider>
  );
}
