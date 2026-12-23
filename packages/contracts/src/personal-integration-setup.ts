/**
 * Personal integration setup: a person connecting their own account to an
 * integration and using it in their own chats, without administering the
 * workspace. One shared definition for the API, the SDK and every client.
 */
import { integrationDefinitionIdFromCapabilityId } from "./integration-capability-id";

/** The narrow permission. `connections:write` includes it. */
export const PERSONAL_INTEGRATION_SETUP_PERMISSION = "connections:personal" as const;

/**
 * `details.code` of the refusal to turn your own login on in a workspace
 * that hasn't turned its connector on, where only an admin may turn it on.
 * Its message says so in a person's words; nothing was changed.
 */
export const OWN_LOGIN_CONNECTOR_NEEDS_ADMIN_CODE = "own_login_connector_needs_admin" as const;

/**
 * Adding integrations to a workspace: installing and removing plugins and API
 * integrations, adding custom MCP servers, turning on a catalog integration
 * that is not on yet, and configuring an installed integration's sources.
 * Members hold `connections:write`; integration admins hold
 * `capabilities:manage`, which also keeps what stays admin work: tool approval
 * rules (Allow/Ask/Block), auto-approval, changing an integration that is
 * already on, and turning one off for everyone. The organization's integration
 * policy still decides what may be added, and an organization can reserve
 * turning integrations on for admins.
 */
export const INTEGRATION_SETUP_PERMISSION = "connections:write" as const;

/**
 * Who the organization lets turn integrations on: `"members"` (the default)
 * or only integration admins (`"admins"`). The workspace capability catalog
 * reports it as `memberIntegrationSetup`; omitted means `"members"`.
 */
export type MemberIntegrationSetup = "members" | "admins";

/** Whether this grant holds integration admin rights (`capabilities:manage`). */
function isIntegrationAdmin(grant: {
  permissions: readonly string[];
  permissionMode?: "legacy" | "explicit" | undefined;
}): boolean {
  return (
    grant.permissions.includes("capabilities:manage") ||
    (grant.permissionMode !== "explicit" && grant.permissions.includes("workspace:admin"))
  );
}

/**
 * Whether this grant may add integrations ({@link INTEGRATION_SETUP_PERMISSION}),
 * given the organization's {@link MemberIntegrationSetup}.
 */
export function canAddIntegrations(
  grant: {
    permissions: readonly string[];
    permissionMode?: "legacy" | "explicit" | undefined;
  },
  memberIntegrationSetup?: MemberIntegrationSetup,
): boolean {
  return (
    isIntegrationAdmin(grant) ||
    (grant.permissions.includes(INTEGRATION_SETUP_PERMISSION) &&
      memberIntegrationSetup !== "admins")
  );
}

/**
 * The broad permissions that include a narrow one about a person's own things
 * (`secrets:write` with its deprecated names).
 */
const INCLUDED_IN: Readonly<Record<string, readonly string[]>> = {
  [PERSONAL_INTEGRATION_SETUP_PERMISSION]: ["connections:write"],
  "secrets:personal": [
    "secrets:write",
    "variable-sets:write",
    "variable-sets:manage",
    "environments:manage",
  ],
};

/** Whether a broader permission in the set includes this narrow one. */
export function includedByBroaderPermission(
  permissions: readonly string[],
  permission: string,
): boolean {
  return (
    Object.hasOwn(INCLUDED_IN, permission) &&
    INCLUDED_IN[permission]!.some((broader) => permissions.includes(broader))
  );
}

/**
 * Literal permission-set coverage for ceilings (organization key policies,
 * delegation limits): the exact permission, or a narrow one through the broad
 * permission that includes it. Grants and policies saved before the narrow
 * permission existed keep their meaning.
 */
export function permissionSetCovers(permissions: readonly string[], permission: string): boolean {
  return permissions.includes(permission) || includedByBroaderPermission(permissions, permission);
}

/** The same access with every narrow name a broad one includes, for readers of a stored set. */
export function withIncludedPermissions<T extends string>(permissions: readonly T[]): T[] {
  const included = Object.keys(INCLUDED_IN) as T[];
  return [
    ...new Set([
      ...permissions,
      ...included.filter((narrow) => includedByBroaderPermission(permissions, narrow)),
    ]),
  ];
}

/**
 * The same access without the narrow names a broad one already includes: what
 * is stored. A release that doesn't know a narrow name yet can then still read
 * the row, while the name is added back when this release reads it.
 */
export function withoutIncludedPermissions<T extends string>(permissions: readonly T[]): T[] {
  return permissions.filter((permission) => !includedByBroaderPermission(permissions, permission));
}

/** Catalog sources reviewed by Opengeni or the deployment operator, never a workspace's own entries. */
const REVIEWED_SOURCES = new Set(["built_in", "configured", "registry"]);

/**
 * Whether a catalog row comes from a reviewed source (built in, configured by
 * the operator, or an imported registry row). The server turns any of these
 * sources sent by a workspace member into `manual`.
 */
export function isReviewedCatalogSource(source: string | null | undefined): boolean {
  return typeof source === "string" && REVIEWED_SOURCES.has(source);
}

/**
 * Whether this deployment cannot start a new connection to a catalog
 * integration: the provider needs an operator-registered OAuth client that is
 * missing here, or the operator has switched the integration's setup off. The
 * catalog projects both as `runtime.operatorOAuthClient.configured === false`.
 * An integration that is already on stays usable and manageable, so it never
 * counts. The Capabilities page, the chat's Connect card and the agent's setup
 * tools all use this one rule, so nothing offers a Connect that cannot finish.
 */
export function deploymentCannotConnect(item: {
  enabled?: boolean | undefined;
  runtime?:
    | {
        available?: boolean | undefined;
        operatorOAuthClient?: { configured: boolean } | undefined;
      }
    | undefined;
}): boolean {
  return item.enabled !== true && item.runtime?.operatorOAuthClient?.configured === false;
}

/**
 * Whether a catalog integration may be turned on for personal accounts by
 * someone holding only the personal setup permission: a reviewed catalog MCP
 * integration that signs each person in with OAuth. Custom MCP servers,
 * API-key integrations and unreviewed registry entries never qualify.
 */
export function isPersonalIntegrationSetupCandidate(item: {
  kind: string;
  source: string;
  authKind?: string | null | undefined;
  stale?: boolean | undefined;
  workspaceId?: string | null | undefined;
  runtime?:
    | { available?: boolean | undefined; catalogTrust?: { state: string } | undefined }
    | undefined;
}): boolean {
  return (
    item.kind === "mcp" &&
    item.authKind === "oauth2" &&
    REVIEWED_SOURCES.has(item.source) &&
    !item.stale &&
    !item.workspaceId &&
    item.runtime?.available === true &&
    (item.source !== "registry" || item.runtime.catalogTrust?.state === "trusted")
  );
}

/**
 * How this person may set up an integration from a card in their chat, read
 * from their workspace grant and the integration's catalog entry:
 *
 * - `"any"`: they may connect a shared or a personal account (and enable it).
 * - `"personal"`: only their own account; the card offers no ownership choice
 *   and enables the integration for personal accounts if it is not on yet.
 * - `null`: they cannot finish setup here.
 *
 * The API enforces the same rules at call time (and an organization can
 * reserve turning integrations on for admins), so this only decides what to
 * offer. Clients, embeds and integration cards should all use this one rule.
 */
export function personalIntegrationSetupAccess(
  grant: { permissions: readonly string[]; permissionMode?: "legacy" | "explicit" | undefined },
  item: Parameters<typeof isPersonalIntegrationSetupCandidate>[0] & {
    enabled?: boolean | undefined;
    connectionRef?: { subjectScope?: string | undefined } | null | undefined;
  },
  memberIntegrationSetup?: MemberIntegrationSetup,
): "any" | "personal" | null {
  const can = (permission: string) =>
    permissionSetCovers(grant.permissions, permission) ||
    (grant.permissionMode !== "explicit" &&
      permission !== "secrets:read" &&
      grant.permissions.includes("workspace:admin"));
  if (!can(PERSONAL_INTEGRATION_SETUP_PERMISSION)) return null;
  // An organization can keep turning integrations on for admins.
  if (!item.enabled && memberIntegrationSetup === "admins" && !can("capabilities:manage"))
    return null;
  // Members may turn on any integration that is not on yet (canAddIntegrations).
  if (can("connections:write") && can("connections:read")) return "any";
  // Already on: connecting one's own account changes no installation, but
  // only an installation that signs each person in can take it.
  if (item.enabled) return item.connectionRef?.subjectScope === "subject" ? "personal" : null;
  return can("capabilities:manage") || isPersonalIntegrationSetupCandidate(item)
    ? "personal"
    : null;
}

/**
 * Whether this person may connect a catalog item from a Connect page, the
 * rule `catalogConnectAccess` (apps/web) shows and the readiness check on
 * Enable reads: an item that is already on, or isn't an MCP integration,
 * never blocks; anything else follows {@link personalIntegrationSetupAccess}.
 */
export function catalogItemConnectable(
  grant: Parameters<typeof personalIntegrationSetupAccess>[0],
  item: Parameters<typeof personalIntegrationSetupAccess>[1],
  memberIntegrationSetup?: MemberIntegrationSetup,
): boolean {
  if (item.kind !== "mcp" || item.enabled) return true;
  return personalIntegrationSetupAccess(grant, item, memberIntegrationSetup) !== null;
}

/**
 * What an agent's setup card for one capability can offer this person in
 * their chat, read from their workspace grant and the capability's catalog
 * entry (`undefined` when the catalog has none):
 *
 * - `"card"`: an OAuth MCP integration they can connect from the card;
 *   `personalOnly` when only their own account is allowed.
 * - `"integration"`: a deployment's reviewed integration definition they
 *   connect with their own account.
 * - `"unavailable"`: they cannot finish this setup from the chat.
 * - `"default"`: not decided here (other kinds of setup keep their own row).
 *   A plugin they can install is `"default"` too: its card installs it.
 *
 * The chat card and the agent's setup tool both use this rule, so what the
 * agent says matches what the card offers.
 */
export type InChatCapabilitySetup =
  | { kind: "card"; personalOnly: boolean }
  | { kind: "integration" }
  | { kind: "unavailable" }
  | { kind: "default" };

export function inChatCapabilitySetup(
  grant: { permissions: readonly string[]; permissionMode?: "legacy" | "explicit" | undefined },
  capabilityId: string,
  item:
    | (Parameters<typeof personalIntegrationSetupAccess>[1] & {
        authKind?: string | null | undefined;
        runtime?: { operatorOAuthClient?: { configured: boolean } | undefined } | undefined;
      })
    | undefined,
  memberIntegrationSetup?: MemberIntegrationSetup,
): InChatCapabilitySetup {
  const can = (permission: string) =>
    grant.permissions.includes(permission) ||
    (grant.permissionMode !== "explicit" && grant.permissions.includes("workspace:admin"));
  if (integrationDefinitionIdFromCapabilityId(capabilityId)) {
    // Connecting your own account is the whole step: the integration's tools
    // are installed for that account only, never for the workspace, so the
    // personal setup permission (included in connections:write) is enough.
    return can("sessions:control") &&
      (can(PERSONAL_INTEGRATION_SETUP_PERMISSION) || can("connections:write"))
      ? { kind: "integration" }
      : { kind: "unavailable" };
  }
  if (capabilityId.startsWith("plugin:")) {
    // Installing a plugin adds Skills and MCP servers for the whole workspace,
    // which members may do (canAddIntegrations).
    return can("sessions:control") && canAddIntegrations(grant, memberIntegrationSetup)
      ? { kind: "default" }
      : { kind: "unavailable" };
  }
  if (capabilityId === "api:github-personal") {
    // The person connects their own GitHub account (PERSONAL_GITHUB_CAPABILITY_ID):
    // the connect route requires connections:write for that exact person.
    return can("connections:write") ? { kind: "default" } : { kind: "unavailable" };
  }
  // Nobody can finish a connection this deployment cannot start.
  if (item && deploymentCannotConnect(item)) return { kind: "unavailable" };
  if (!item || item.kind !== "mcp" || item.authKind !== "oauth2") return { kind: "default" };
  if (!can("sessions:control")) return { kind: "unavailable" };
  const usesSharedAccount =
    item.enabled === true &&
    item.connectionRef !== null &&
    item.connectionRef !== undefined &&
    item.connectionRef.subjectScope !== "subject";
  if (usesSharedAccount)
    return can("connections:read")
      ? { kind: "card", personalOnly: false }
      : { kind: "unavailable" };
  const access = personalIntegrationSetupAccess(grant, item, memberIntegrationSetup);
  return access ? { kind: "card", personalOnly: access === "personal" } : { kind: "unavailable" };
}
