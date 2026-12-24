import type { IntegrationDefinition } from "@opengeni/capabilities";
import {
  CapabilityCatalogItem,
  OPENGENI_BROWSER_EXTENSION_URL,
  ToolAuthNeededPayload,
  type UserSetupBlocker,
  integrationDefinitionCapabilityId,
} from "@opengeni/contracts";
import {
  MICROSOFT_DYNAMICS_CAPABILITY_ID,
  MICROSOFT_DYNAMICS_CONNECTION_NAME,
} from "@opengeni/contracts/microsoft-dynamics";
import { PERSONAL_GITHUB_CAPABILITY_ID } from "@opengeni/contracts/personal-github";
import { type BrowserExtension, CONNECTED_MACHINE_CAPABILITY_ID } from "./user-setup";

/**
 * What people call each reviewed definition when they ask for it. Someone asks
 * for "my Hotmail" or "Outlook", not "Microsoft Graph mail", so the names of
 * the consumer and work mail services are search tags here. Beyond each
 * definition's own name, tags are only names that mean Microsoft: generic
 * words (email, inbox, chat, meetings, files) would outrank Gmail, Google
 * Calendar, Slack or Google Drive for requests that never mention Microsoft.
 * Search splits "live.com" into the bare word "live", so Live addresses are
 * named in the description only.
 */
const INTEGRATION_DEFINITION_DISCOVERY: Readonly<
  Record<string, { description: string; category: string; tags: readonly string[] }>
> = {
  "microsoft-outlook-mail": {
    description:
      "Read, search, send and organize email in the person's own Microsoft mailbox: an Outlook.com, Hotmail, Live.com or MSN address, or a work or school Microsoft 365 (Exchange) account.",
    category: "communication",
    tags: [
      "outlook",
      "hotmail",
      "outlook.com",
      "hotmail.com",
      "msn.com",
      "exchange",
      "microsoft",
      "microsoft-365",
      "office-365",
    ],
  },
  "microsoft-outlook-calendar": {
    description:
      "Read and manage events, meetings and availability in the person's own Outlook calendar (Outlook.com, Hotmail, Live or a work or school Microsoft 365 account).",
    category: "productivity",
    tags: ["outlook", "calendar", "exchange", "microsoft", "microsoft-365", "office-365"],
  },
  "microsoft-outlook-contacts": {
    description:
      "Read and manage contacts and people in the person's own Outlook address book (Outlook.com, Hotmail, Live or a work or school Microsoft 365 account).",
    category: "productivity",
    tags: ["outlook", "contacts", "exchange", "microsoft", "microsoft-365", "office-365"],
  },
  "microsoft-onedrive": {
    description:
      "Find, read, upload and share files in the person's own OneDrive (personal, or work or school Microsoft 365), including files shared with them. Use SharePoint to find team sites, libraries and lists.",
    category: "productivity",
    tags: ["onedrive", "microsoft", "microsoft-365", "office-365"],
  },
  "microsoft-sharepoint": {
    description:
      "Search SharePoint, find team sites, browse document libraries and read files, read or update list items, and look up colleagues in the organization directory, with a work or school Microsoft 365 account. Personal Microsoft accounts are not supported.",
    category: "productivity",
    tags: ["sharepoint", "microsoft", "microsoft-365", "office-365"],
  },
  "microsoft-teams": {
    description:
      "Read and search the person's teams, channels and chats, send messages as them, and look up colleagues with their role, manager and reports, with a work or school Microsoft 365 account. Personal Microsoft accounts are not supported.",
    category: "communication",
    tags: ["teams", "microsoft-teams", "microsoft", "microsoft-365", "office-365"],
  },
};

/**
 * The catalog category chosen for a reviewed integration definition, if one
 * was. Its catalog entry shows "productivity" when none was chosen.
 */
export function integrationDefinitionCategory(definitionId: string): string | undefined {
  return INTEGRATION_DEFINITION_DISCOVERY[definitionId]?.category;
}

/**
 * Agent-facing entries for the reviewed API integration definitions this
 * deployment can connect. Like the GitHub App and Connected Machine entries,
 * these are recommendations for the native Connect flow, not rows in the
 * Capabilities UI catalog (which shows these definitions as their own rows).
 * Each person connects their own account; the card installs the definition's
 * reviewed tools for that account.
 */
export function integrationDefinitionCapabilityRecommendations(
  definitions: readonly IntegrationDefinition[],
): CapabilityCatalogItem[] {
  return definitions.map((definition) => {
    const discovery = INTEGRATION_DEFINITION_DISCOVERY[definition.id];
    const provider = definition.provider.id === "microsoft" ? "Microsoft" : "Google";
    return CapabilityCatalogItem.parse({
      id: integrationDefinitionCapabilityId(definition.id),
      kind: "api",
      source: "built_in",
      name: definition.name,
      description: discovery?.description ?? definition.summary,
      category: integrationDefinitionCategory(definition.id) ?? "productivity",
      tags: [...(discovery?.tags ?? [definition.provider.id])],
      homepageUrl: null,
      providerDomain: definition.provider.id === "microsoft" ? "microsoft.com" : "google.com",
      authModel: "oauth2_authorization_code",
      authKind: "oauth2",
      surfaceType: "integration_definition",
      tools: [],
      runtime: {
        available: true,
        notes: `Each person connects their own ${provider} account from the chat card.`,
      },
      lifecycle: {
        status: "available",
        readiness: "setup_required",
        detail: "Connect an account from the chat card.",
        managedBy: "platform",
      },
      actions: ["connect", "inspect"],
      metadata: {
        integrationDefinitionId: definition.id,
        recommendationOnly: true,
      },
    });
  });
}

export function nativeConnectionCapabilityRecommendations(
  options: {
    connectedMachines?: boolean;
    /** Personal GitHub OAuth is enabled: offer the person's own GitHub identity. */
    personalGitHub?: boolean;
    /** All my repositories is offered: the person may allow all their repositories. */
    personalGitHubAllRepositories?: boolean;
    browserExtension?: BrowserExtension;
    /** Reviewed API integration definitions this deployment can connect here. */
    integrationDefinitions?: readonly IntegrationDefinition[];
    /** This deployment has its Microsoft Dynamics sign-in app configured. */
    microsoftDynamics?: boolean;
  } = {},
): CapabilityCatalogItem[] {
  const extensionUrl = options.browserExtension?.installUrl ?? OPENGENI_BROWSER_EXTENSION_URL;
  const items = [
    CapabilityCatalogItem.parse({
      id: "api:github-app",
      kind: "api",
      source: "built_in",
      name: "GitHub App",
      description:
        "The Opengeni GitHub App: work appears as the Opengeni bot, shared with the workspace, installed per organization or account. Use for 'install the GitHub app' or giving Opengeni access to an org's repositories.",
      category: "source-control",
      tags: ["github", "repositories", "source-control", "github app", "install", "bot"],
      homepageUrl: "https://github.com",
      providerDomain: "github.com",
      authModel: "github_app_owner_consent",
      authKind: "oauth2",
      surfaceType: "first_party_github",
      tools: [{ kind: "mcp", id: "opengeni" }],
      runtime: {
        available: true,
        notes:
          "GitHub credentials stay host-owned; a workspace owner must approve repository access.",
      },
      lifecycle: {
        status: "available",
        readiness: "setup_required",
        detail: "Connect GitHub from the repository resource flow.",
        managedBy: "platform",
      },
      actions: ["connect", "inspect"],
      metadata: {
        endpointPath: "/v1/workspaces/{workspaceId}/github/app",
        firstPartyMcpTools: [
          "github_connect_link",
          "github_repositories_list",
          "github_repository_attach",
        ],
        recommendationOnly: true,
      },
    }),
  ];
  if (options.personalGitHub) {
    items.push(
      CapabilityCatalogItem.parse({
        id: PERSONAL_GITHUB_CAPABILITY_ID,
        kind: "api",
        source: "built_in",
        name: "Your GitHub",
        description: `The person's own GitHub account: commits, branches, pull requests and reviews appear under their name, only in chats they start, on repositories they choose${options.personalGitHubAllRepositories ? " or all of theirs" : ""}. Use for 'connect my GitHub', 'use my account' or 'do it as me'.`,
        category: "source-control",
        tags: [
          "github",
          "repositories",
          "source-control",
          "my github",
          "personal",
          "my account",
          "as me",
          "identity",
        ],
        homepageUrl: "https://github.com",
        providerDomain: "github.com",
        authModel: "github_personal_oauth",
        authKind: "oauth2",
        surfaceType: "first_party_github_personal",
        tools: [{ kind: "mcp", id: "opengeni" }],
        runtime: {
          available: true,
          notes:
            "Only the person can connect their own GitHub account; the token never reaches the sandbox.",
        },
        lifecycle: {
          status: "available",
          readiness: "setup_required",
          detail: "The person connects their GitHub account from the chat card.",
          managedBy: "platform",
        },
        actions: ["connect", "inspect"],
        metadata: {
          firstPartyMcpTools: ["github_connect_link"],
          recommendationOnly: true,
        },
      }),
    );
  }
  if (options.connectedMachines) {
    items.push(
      CapabilityCatalogItem.parse({
        id: CONNECTED_MACHINE_CAPABILITY_ID,
        kind: "api",
        source: "built_in",
        name: "Connected Machine",
        description:
          "Run this chat on the person's own computer or server (Mac, Linux or Windows), and optionally let agents use their Chrome through the browser extension.",
        category: "compute",
        tags: [
          "machine",
          "computer",
          "laptop",
          "desktop",
          "mac",
          "macbook",
          "linux",
          "windows",
          "server",
          "gpu",
          "local",
          "self-hosted",
          "chrome",
          "browser",
          "extension",
          "terminal",
        ],
        homepageUrl: null,
        providerDomain: "opengeni.ai",
        authModel: "connected_machine_enrollment",
        authKind: "none",
        surfaceType: "first_party_connected_machine",
        tools: [{ kind: "mcp", id: "opengeni" }],
        runtime: {
          available: true,
          notes: `The person sets up their machine from the chat card. The Chrome browser extension (${extensionUrl}) works only after the machine is connected.`,
        },
        lifecycle: {
          status: "available",
          readiness: "setup_required",
          detail: "Connect a machine from the chat card.",
          managedBy: "platform",
        },
        actions: ["connect", "inspect"],
        metadata: {
          firstPartyMcpTools: [
            "sandboxes_list",
            "sandbox_swap",
            "run_on",
            "connected_machine_enroll_token",
            "connected_machine_enable_screen_control",
          ],
          browserExtensionUrl: extensionUrl,
          recommendationOnly: true,
        },
      }),
    );
  }
  if (options.microsoftDynamics) {
    items.push(
      CapabilityCatalogItem.parse({
        id: MICROSOFT_DYNAMICS_CAPABILITY_ID,
        kind: "api",
        source: "built_in",
        name: MICROSOFT_DYNAMICS_CONNECTION_NAME,
        description:
          "Read and update the person's Dynamics 365 Sales, Customer Service and other Dataverse apps, Business Central, or Finance and Operations data (accounts, contacts, opportunities, customers, invoices and any other table) as them, with their Microsoft work account.",
        // Product names only: a question that names no system must not rank
        // Dynamics above other CRMs.
        category: "sales",
        tags: [
          "dynamics",
          "dynamics 365",
          "microsoft dynamics",
          "d365",
          "dataverse",
          "power apps",
          "business central",
        ],
        homepageUrl: "https://dynamics.microsoft.com",
        providerDomain: "dynamics.com",
        authModel: "oauth2_authorization_code",
        authKind: "oauth2",
        surfaceType: "microsoft_dynamics",
        tools: [],
        runtime: {
          available: true,
          notes:
            "Each connection is one Dynamics environment, identified by the web address the person opens Dynamics at.",
        },
        lifecycle: {
          status: "available",
          readiness: "setup_required",
          detail: "Connect an environment from the chat card.",
          managedBy: "platform",
        },
        actions: ["connect", "inspect"],
        metadata: { recommendationOnly: true },
      }),
    );
  }
  items.push(
    ...integrationDefinitionCapabilityRecommendations(options.integrationDefinitions ?? []),
  );
  return items;
}

/**
 * The `tool.auth_needed` payload of the setup card that fixes a person-fixable
 * tool refusal (see USER_SETUP_BLOCKERS). Every tool and route that hits such a
 * refusal posts this same card in the calling turn, so the person sees the fix
 * on the first attempt. Null when the blocker's capability is not a native
 * card this deployment can show.
 */
export function userSetupCardPayload(
  blocker: UserSetupBlocker,
  options: { toolName: string; requestedSandboxId?: string | null },
): ToolAuthNeededPayload | null {
  const item = nativeConnectionCapabilityRecommendations({ connectedMachines: true }).find(
    (candidate) => candidate.id === blocker.capabilityId,
  );
  if (!item) return null;
  return ToolAuthNeededPayload.parse({
    serverId: "opengeni",
    toolName: options.toolName,
    // Built-in capabilities are Opengeni's own; a blank domain must not fail the card.
    providerDomain: item.providerDomain?.trim() || "opengeni.local",
    reason: "missing_connection",
    capability: {
      id: item.id,
      name: item.name,
      kind: item.kind,
      source: item.source,
      action: "connect",
      rationale: blocker.rationale,
      requiredVariables: [],
    },
    ...(options.requestedSandboxId ? { requestedSandboxId: options.requestedSandboxId } : {}),
    ...(blocker.purpose ? { purpose: blocker.purpose } : {}),
  });
}
