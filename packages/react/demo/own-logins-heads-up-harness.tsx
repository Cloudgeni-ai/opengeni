// Preview harness: the production chat composer with the owner's own-logins
// heads-up in its header, as a chat shared with the workspace shows it, styled
// by the web app's own stylesheet. Sample accounts only; switches change local
// state and nothing reaches an API.
//   ?theme=light|dark   ?logins=one|many|lots   ?fail=1 (every switch fails)
//   ?desktop=macos  the desktop app's document mode (the page under its window bar)
//   many: Gmail connected twice for the same account (the duplicate case),
//         plus Google Calendar, Google Drive, Slack and a workspace's own
//         MCP server (Opengeni Production), as a real catalog lists them.
//   lots: twelve accounts, some with long names.
import type { CapabilityCatalogItem, ConnectionMetadata } from "@opengeni/sdk";
import { ChatComposer, type ComposerState } from "@opengeni/react";
import { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  OwnLoginsSharedHeadsUp,
  ownLoginLogoResolver,
  ownLoginsInUse,
  type OwnLoginInUse,
} from "@opengeni/react/app/components/capabilities/own-logins-shared-heads-up";
import { connectionLogos } from "@opengeni/react/app/lib/connection-logos";
import { configureContentHosting } from "@opengeni/react/app/lib/content-hosting";
// A logo the catalog stores as an asset (Slack's), as the API would serve it.
import slackLogo from "@/assets/integration-logos/slack.png";
import type { ConnectedAccountGroup } from "@opengeni/react/app/components/capabilities/session-connection-accounts";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const dark = params.get("theme") !== "light";
const loginsParam = params.get("logins");
// Themed like the app: the whole document (lib/appearance.tsx), not a subtree.
document.documentElement.dataset.ogTheme = dark ? "dark" : "light";
document.documentElement.classList.toggle("dark", dark);
document.documentElement.style.colorScheme = dark ? "dark" : "light";
// The desktop app marks the document the same way (lib/desktop.tsx).
if (params.get("desktop") === "macos") document.documentElement.dataset.desktop = "macos";
// The web app loads remote images through its image proxy; this page has
// none, so it loads the site icons it shows directly.
configureContentHosting({
  imageProxy: { url: "/image-proxy", directOrigins: ["https://opengeni.ai"] },
});

const SUBJECT = "user:preview";

/** Catalog rows shaped like the real ones: Google's reviewed MCP servers carry
 * no stored logo asset, Slack does, and a server the workspace added itself
 * has only its address. */
function catalogItem(
  serverId: string,
  name: string,
  fields: Partial<CapabilityCatalogItem>,
): CapabilityCatalogItem {
  return {
    id: `mcp:${serverId}`,
    kind: "mcp",
    source: "registry",
    name,
    description: null,
    category: "integrations",
    tags: [],
    homepageUrl: null,
    endpointUrl: null,
    installUrl: null,
    authModel: null,
    providerDomain: null,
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
    runtime: { available: true, mcpServerId: serverId },
    lifecycle: { status: "ready", readiness: "ready", detail: null, managedBy: "workspace" },
    actions: [],
    enabled: true,
    enabledReason: null,
    connectionRef: null,
    metadata: {},
    ...fields,
  } as CapabilityCatalogItem;
}

const google = (service: string, name: string, hash: string) =>
  catalogItem(service, name, {
    id: `mcp:integrations-sh:${service}mcp-googleapis-com-${hash}`,
    mcpUrl: `https://${service}mcp.googleapis.com/mcp/v1`,
    providerDomain: `${service}mcp.googleapis.com`,
  });
const CATALOG: CapabilityCatalogItem[] = [
  google("gmail", "Gmail", "0396599e6a98"),
  google("calendar", "Google Calendar", "5c1f0e2a7b44"),
  google("drive", "Google Drive", "a9e3d71c0f52"),
  catalogItem("slack", "Slack", {
    mcpUrl: "https://mcp.slack.com/mcp",
    providerDomain: "slack.com",
    logoAssetPath: "catalog-assets/slack.png",
  }),
  catalogItem("opengeni-production-1duih3f", "Opengeni Production", {
    source: "manual",
    category: "custom",
    endpointUrl: "https://app.opengeni.ai/v1/workspaces/ws-1/mcp",
  }),
];
const ASSETS: Record<string, string> = { "catalog-assets/slack.png": slackLogo };
const assetUrl = (path: string | null) => (path ? (ASSETS[path] ?? null) : null);

// As the chat page resolves them.
const logoFor = ownLoginLogoResolver(connectionLogos(CATALOG, assetUrl));

function connection(
  provider: string,
  metadata: Record<string, unknown>,
  grant: string,
): ConnectionMetadata {
  return {
    id: crypto.randomUUID(),
    accountId: "account",
    workspaceId: "personal",
    authorityId: crypto.randomUUID(),
    subjectId: SUBJECT,
    providerDomain: provider,
    kind: "oauth2",
    status: "active",
    metadata,
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    createdBySubjectId: SUBJECT,
    updatedBySubjectId: SUBJECT,
    createdAt: "2026-10-30T00:00:00Z",
    updatedAt: "2026-10-30T00:00:00Z",
    turnedOnHere: true,
    turnedOnHereGrantId: grant,
  };
}

const account = { email: "bendik@cloudgeni.ai" };
const lots: ConnectedAccountGroup[] = [
  ["Gmail", ["bendik@cloudgeni.ai", "bendik.sample.with.a.long.address@example.com"]],
  ["Google Drive", ["bendik@cloudgeni.ai"]],
  ["Google Calendar", ["bendik@cloudgeni.ai"]],
  ["Slack", ["bendik"]],
  ["Atlassian (v1)", ["bendik@cloudgeni.ai"]],
  ["Linear", ["bendik@cloudgeni.ai"]],
  ["Notion", ["bendik@cloudgeni.ai"]],
  ["GitHub", ["bendik"]],
  ["Outlook Mail", ["bendik@cloudgeni.onmicrosoft.com"]],
  ["Customer Success Analytics Workspace Reporting", ["bendik@cloudgeni.ai"]],
  ["Stripe", ["bendik@cloudgeni.ai"]],
].map(([name, emails], index) => ({
  serverId: `server-${index}`,
  name: name as string,
  accounts: (emails as string[]).map((email, at) =>
    connection(
      name === "Gmail"
        ? "gmail.com"
        : name === "GitHub"
          ? "github.com"
          : `provider-${index}.example`,
      { email },
      `grant-${index}-${at}`,
    ),
  ),
}));

const initialGroups: ConnectedAccountGroup[] =
  loginsParam === "lots"
    ? lots
    : loginsParam === "one"
      ? [
          {
            serverId: "gmail",
            name: "Gmail",
            accounts: [connection("gmailmcp.googleapis.com", account, "g1")],
          },
        ]
      : [
          {
            serverId: "gmail",
            name: "Gmail",
            // Connected twice: two connections for one Google account.
            accounts: [
              connection("gmailmcp.googleapis.com", account, "g1"),
              connection("gmailmcp.googleapis.com", account, "g2"),
            ],
          },
          {
            serverId: "opengeni-production-1duih3f",
            name: "Opengeni Production",
            accounts: [connection("app.opengeni.ai", account, "o1")],
          },
          {
            serverId: "calendar",
            name: "Google Calendar",
            accounts: [connection("calendarmcp.googleapis.com", account, "c1")],
          },
          {
            serverId: "drive",
            name: "Google Drive",
            accounts: [connection("drivemcp.googleapis.com", account, "d1")],
          },
          {
            serverId: "slack",
            name: "Slack",
            accounts: [
              connection(
                "slack.com",
                { slackUserName: "bendik", slackTeamName: "Cloudgeni" },
                "s1",
              ),
            ],
          },
        ];

function Preview() {
  const [groups, setGroups] = useState(initialGroups);
  const [value, setValue] = useState("");
  const composer = useMemo<ComposerState>(
    () => ({
      value,
      setValue,
      hasDraftContent: () => value.trim().length > 0,
      send: async () => true,
      steer: async () => true,
      sending: false,
      canSend: value.trim().length > 0,
      pause: async () => {},
      pausing: false,
      resume: async () => {},
      resumeScope: async () => {},
      resuming: false,
      draft: null,
      draftRevision: 0,
      draftLoading: false,
      draftSaving: false,
      draftConflict: null,
      applyDraft: () => {},
      reloadDraft: async () => {},
      resolveDraftConflict: async () => {},
      restoredResources: [],
      removeRestoredResource: () => {},
      error: null,
      clearError: () => {},
    }),
    [value],
  );
  const logins = ownLoginsInUse(groups, {}, SUBJECT);
  // As the session does: turning a login off here revokes its grants, so the
  // inventory reads it as off; turning it on issues a grant again. `?fail=1`
  // makes every change fail.
  const change = async (login: OwnLoginInUse, on: boolean) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (params.get("fail") === "1") throw new Error("Preview failure");
    const ids = new Set(login.accounts.map((entry) => entry.id));
    setGroups((current) =>
      current.map((group) => ({
        ...group,
        accounts: group.accounts.map((entry) =>
          ids.has(entry.id)
            ? {
                ...entry,
                turnedOnHere: on,
                turnedOnHereGrantId: on ? `grant-${crypto.randomUUID()}` : null,
              }
            : entry,
        ),
      })),
    );
  };
  return (
    <div className="og-root flex h-screen flex-col bg-og-bg text-og-fg">
      <div className="min-h-0 flex-1" />
      <div className="shrink-0 px-4 pb-4" data-shot="">
        <div className="mx-auto w-full max-w-3xl">
          <ChatComposer
            responsiveBasis="container"
            composer={composer}
            placeholder="Send a follow-up…"
            transcription={{}}
            header={
              <OwnLoginsSharedHeadsUp
                logins={logins}
                className="px-3.5 pt-2.5 md:px-4"
                logoFor={logoFor}
                onChange={change}
              />
            }
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
