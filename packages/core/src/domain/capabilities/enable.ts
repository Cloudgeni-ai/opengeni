import type { Settings } from "@opengeni/config";
import {
  type AccessGrant,
  type CapabilityCatalogItem,
  type CapabilityInstallation,
  type EnableCapabilityRequest,
  type OrganizationIntegrationPolicy,
  assertOrganizationIntegrationAllowed,
} from "@opengeni/contracts";
import { isPersonalIntegrationSetupCandidate } from "@opengeni/contracts/personal-integration-setup";
import {
  type Database,
  type OrganizationConnectorRow,
  disableCapabilityInstallation,
  enableCapabilityInstallation,
  encryptEnvironmentValue,
  getCapabilityInstallation,
  getConnectionMetadata,
  isOrganizationConnectorOverride,
  listOrganizationConnectorsReachingWorkspace,
  organizationConnectorAsInstallation,
  organizationConnectorLogin,
  restoreOrganizationConnectorInWorkspace,
  setWorkspaceCapabilityCatalogItemLogo,
  turnOffOrganizationConnectorInWorkspace,
} from "@opengeni/db";
import { withLockedCapabilityInstallation } from "@opengeni/db/capability-reconciliation";
import {
  withOrganizationIntegrationAcquisition,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { pinnedFetch } from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { isDeepStrictEqual } from "node:util";
import { assertMcpCredentialContentFlowAllowed } from "../mcp-credential-content-flow";
import { type McpServerLogoStorage, storeMcpServerLogo } from "../mcp-server-logo";
import { requireCatalogItem } from "./catalog";
import { installationConnectionRef } from "./catalog-values";
import { isReservedCodexAppsCatalogItem } from "./codex-apps";
import {
  assertRequiredMcpCredentialHeaders,
  canonicalDomain,
  normalizedMcpCredentialHeaders,
  requireCapabilityHeaderEncryption,
  resolveMcpCredentialHeaders,
  validateMcpCapabilityConnectionRef,
} from "./mcp-credentials";
import {
  type McpCapabilityProbe,
  authDeferredMcpConnectivity,
  validateMcpCapabilityConnection,
} from "./mcp-probe";

type EnableCapabilityInput = {
  db: Database;
  grant: AccessGrant;
  accountId: string;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
  /**
   * The caller holds only the personal setup permission: turn a reviewed
   * OAuth integration on for personal accounts if it is not on yet, and
   * change nothing else. See {@link assertPersonalIntegrationSetupRequest}.
   */
  personalSetup?: boolean;
  /**
   * The caller is a member, not an integration admin (see
   * `INTEGRATION_SETUP_PERMISSION`): turn any integration on if it is not on
   * yet, with their own or a shared account, but never change one that is
   * already on, turn back on one an admin turned off, or choose its tool
   * approval. See {@link assertMemberIntegrationSetupRequest}.
   */
  memberSetup?: boolean;
  payload: EnableCapabilityRequest;
  probeMcpServer?: McpCapabilityProbe;
  /** Where a workspace MCP server's advertised icon is stored as its catalog logo. */
  mcpServerLogoStorage?: McpServerLogoStorage | null;
  /** Server-owned receipt from a just-verified native Connect credential.
   * Never projected into EnableCapabilityRequest or accepted from a client. */
  verifiedConnection?: {
    id: string;
    version: number;
    endpointUrl: string;
    connectivity: Record<string, unknown>;
  };
};

export async function enableCapability(
  input: EnableCapabilityInput,
): Promise<CapabilityInstallation> {
  const prepared = await prepareCapabilityEnable(input);
  return await prepared.commit(input.db);
}

/** Personal and member setup never turn back on what an admin turned off. */
function assertSetupLeftInstallationOn(installation: CapabilityInstallation): void {
  if (installation.status !== "active")
    throw new HTTPException(409, {
      message: "An admin turned this integration off; ask them to turn it back on",
    });
}

/**
 * What the personal setup permission may enable: a reviewed catalog OAuth
 * integration (never a custom MCP server or an API-key integration), for
 * personal accounts only (each person signs in to their own account: no
 * shared connection, credential headers, config or metadata).
 */
function assertPersonalIntegrationSetupRequest(
  item: CapabilityCatalogItem,
  payload: EnableCapabilityRequest,
): void {
  if (!isPersonalIntegrationSetupCandidate(item))
    throw new HTTPException(403, {
      message: `Only an admin can turn on ${item.name}. Ask an admin to turn it on first, then connect your account.`,
    });
  const ref = payload.connectionRef;
  if (
    !ref ||
    ref.subjectScope !== "subject" ||
    ref.kind !== "oauth2" ||
    ref.connectionId ||
    ref.authoritySource === "host" ||
    ref.accountSelection ||
    ref.selectedResources ||
    Object.keys(payload.headers ?? {}).length > 0 ||
    Object.keys(payload.config ?? {}).length > 0 ||
    Object.keys(payload.metadata ?? {}).length > 0
  )
    throw new HTTPException(403, {
      message:
        "Without integration admin rights, an integration can only be turned on for personal accounts",
    });
}

/**
 * What a member may enable: anything not on yet, but tool approval stays with
 * admins. An explicit `requireApproval` overrides the catalog's recommendation,
 * so only asking for every tool (which can never widen it) is accepted.
 */
function assertMemberIntegrationSetupRequest(payload: EnableCapabilityRequest): void {
  if (
    Object.hasOwn(payload.config ?? {}, "requireApproval") &&
    payload.config.requireApproval !== true
  )
    throw new HTTPException(403, {
      message: "Only an admin can choose which tools run without asking",
    });
}

/**
 * Personal and member setup both need the organization to let members turn on
 * integrations (`personalIntegrationSetup: "members"`, the default).
 */
export function assertMemberIntegrationSetupAllowed(policy: OrganizationIntegrationPolicy): void {
  if (policy.personalIntegrationSetup !== "members")
    throw new HTTPException(403, {
      message: "Your organization lets only admins turn on integrations",
    });
}

/** {@link assertMemberIntegrationSetupAllowed} for a route without its own policy transaction. */
export async function requireMemberIntegrationSetupAllowed(
  db: Database,
  scope: { accountId: string; workspaceId: string },
): Promise<void> {
  await withOrganizationIntegrationPolicyFence(db, scope, async (_tx, policy) =>
    assertMemberIntegrationSetupAllowed(policy),
  );
}

/** Probe outside a durable Connect commit; persist the exact prepared settings
 * inside the caller's authorized receipt transaction. Native enable uses this too. */
export async function prepareCapabilityEnable(input: EnableCapabilityInput) {
  const organizationOverride = await organizationConnectorEnableShortcut(input);
  if (organizationOverride) return organizationOverride;
  input = { ...input, payload: structuredClone(input.payload) };
  const item = await requireCatalogItem(
    input.db,
    input.workspaceId,
    input.settings,
    input.capabilityId,
  );
  if (isReservedCodexAppsCatalogItem(item))
    throw new HTTPException(422, {
      message: "Codex Apps use the dedicated account designation flow",
    });
  if (item.kind === "skill") {
    throw new HTTPException(409, {
      message: "Install Skills through the Skill library or source import flow",
    });
  }
  if (item.kind === "api") {
    throw new HTTPException(409, {
      message: "Install API Integrations through the Integration Definitions flow",
    });
  }
  if (item.kind === "plugin") {
    throw new HTTPException(409, {
      message: "Install Plugins through the Plugin Package flow",
    });
  }

  if (item.kind === "mcp" && !item.runtime.available) {
    throw new HTTPException(422, {
      message: "MCP capabilities need a remote streamable HTTP endpoint before they can be enabled",
    });
  }
  if (input.personalSetup) {
    assertPersonalIntegrationSetupRequest(item, input.payload);
    // Create-only: an existing installation is returned unchanged.
    input.payload.onlyIfUninstalled = true;
  } else if (input.memberSetup) {
    assertMemberIntegrationSetupRequest(input.payload);
    // Create-only: an existing installation is returned unchanged.
    input.payload.onlyIfUninstalled = true;
  }
  let installationMetadata = input.payload.metadata;
  // Credential-header storage is written exclusively by this flow; strip the
  // reserved keys from caller-provided config so the stored shape stays
  // trustworthy and no plaintext credentials sneak in through config.headers.
  let installationConfig: Record<string, unknown> = { ...input.payload.config };
  delete installationConfig.headers;
  delete installationConfig.headersEncrypted;
  delete installationConfig.headerNames;
  delete installationConfig.connectionRef;
  let mcpServerLogoAssetPath: string | null = null;
  if (item.kind === "mcp") {
    if (
      mcpEndpointRequiresPersonalConnection(item) &&
      (input.payload.connectionRef?.subjectScope !== "subject" ||
        Object.keys(input.payload.headers ?? {}).length > 0)
    ) {
      throw new HTTPException(422, {
        message: "Google connector requires a personal-owned connection reference",
      });
    }
    // This generic, potentially workspace-authored catalog is not proof of a
    // curated provider identity. Dedicated Connect adapters classify separately.
    const unchanged = await withOrganizationIntegrationPolicyFence(
      input.db,
      input,
      async (tx, policy) => {
        if (input.personalSetup || input.memberSetup) assertMemberIntegrationSetupAllowed(policy);
        const existing = await unchangedMcpInstallation(
          { ...input, db: tx },
          item,
          installationConfig,
        );
        if (existing) return existing;
        assertOrganizationIntegrationAllowed(policy, "custom:mcp");
        return null;
      },
    );
    if (unchanged) {
      return {
        commit: (db: Database) =>
          withOrganizationIntegrationPolicyFence(db, input, async (tx) => {
            const current = await unchangedMcpInstallation(
              { ...input, db: tx },
              item,
              installationConfig,
            );
            if (!current || !isDeepStrictEqual(current, unchanged)) {
              throw new HTTPException(409, {
                message: "Capability installation changed; reload before reconciling",
              });
            }
            if (input.personalSetup || input.memberSetup) assertSetupLeftInstallationOn(current);
            return current;
          }),
      };
    }
    const headers = input.verifiedConnection
      ? null
      : await resolveMcpCredentialHeaders(input, item);
    const connectionRef = input.payload.connectionRef
      ? await validateMcpCapabilityConnectionRef(input, item, input.payload.connectionRef)
      : null;
    assertRequiredMcpCredentialHeaders(item, headers, connectionRef);
    // An Opengeni API key reads its organization: EU-only content stays in
    // EU-only workspaces.
    await assertMcpCredentialContentFlowAllowed(input.db, {
      target: { accountId: input.accountId, workspaceId: input.workspaceId },
      url: item.endpointUrl,
      headers,
    });
    if (input.verifiedConnection) await validateVerifiedMcpConnection(input, item);
    let serverInfo: unknown;
    installationMetadata = {
      ...installationMetadata,
      ...(input.verifiedConnection
        ? input.verifiedConnection.connectivity
        : connectionRef && !headers
          ? authDeferredMcpConnectivity()
          : await validateMcpCapabilityConnection(
              item,
              input.probeMcpServer,
              headers ?? undefined,
              input.settings,
              (info) => {
                serverInfo = info;
              },
            )),
    };
    mcpServerLogoAssetPath = await workspaceMcpServerLogo(input, item, serverInfo);
    if (connectionRef) {
      installationConfig.connectionRef = connectionRef;
    }
    if (headers) {
      const key = requireCapabilityHeaderEncryption(input.settings);
      installationConfig.headersEncrypted = Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, encryptEnvironmentValue(key, value)]),
      );
    }
  }
  const installation = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    capabilityId: item.id,
    kind: item.kind,
    config: installationConfig,
    metadata: installationMetadata,
    ...(input.payload.onlyIfUninstalled ? { onlyIfUninstalled: true } : {}),
    // Whoever turns it on or changes it; a member removes only their own.
    installedBySubjectId: input.grant.subjectId,
  };
  const withServerLogo = async (tx: Database, enabled: CapabilityInstallation) => {
    if (mcpServerLogoAssetPath)
      await setWorkspaceCapabilityCatalogItemLogo(tx, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        id: item.id,
        logoAssetPath: mcpServerLogoAssetPath,
      });
    return enabled;
  };
  return {
    commit: (db: Database) =>
      item.kind === "mcp" && (input.personalSetup || input.memberSetup)
        ? withOrganizationIntegrationPolicyFence(db, installation, async (tx, policy) => {
            assertMemberIntegrationSetupAllowed(policy);
            assertOrganizationIntegrationAllowed(policy, "custom:mcp");
            if (input.verifiedConnection)
              await validateVerifiedMcpConnection({ ...input, db: tx }, item);
            const enabled = await enableCapabilityInstallation(tx, installation);
            assertSetupLeftInstallationOn(enabled);
            return withServerLogo(tx, enabled);
          })
        : item.kind === "mcp"
          ? withOrganizationIntegrationAcquisition(db, installation, ["custom:mcp"], async (tx) => {
              if (input.verifiedConnection)
                await validateVerifiedMcpConnection({ ...input, db: tx }, item);
              return withServerLogo(tx, await enableCapabilityInstallation(tx, installation));
            })
          : enableCapabilityInstallation(db, installation),
  };
}

/** Google's MCP servers act as one person's account: only "each person signs in" fits them. */
export function mcpEndpointRequiresPersonalConnection(
  item: Pick<CapabilityCatalogItem, "endpointUrl">,
): boolean {
  return [
    "https://gmailmcp.googleapis.com/mcp/v1",
    "https://drivemcp.googleapis.com/mcp/v1",
    "https://calendarmcp.googleapis.com/mcp/v1",
  ].includes(item.endpointUrl?.replace(/\/+$/u, "") ?? "");
}

/**
 * Enabling a connector the organization serves here (OR-11). An enable that
 * brings no setup of its own (no login, key, config or metadata) means "use
 * the organization's": it removes this workspace's turned-off override, or
 * changes nothing. So does a person connecting their own account to an
 * "each person signs in" connector, which is how they use the organization's
 * setup, not a new one. Personal setup never adds a workspace setup over the
 * organization's (that would replace it for everyone here) and never turns
 * back on what an admin turned off. An admin's enable with a setup of its own
 * becomes this workspace's own installation, which wins; a custom
 * organization server has no definition outside the organization's, so it
 * can only be used as the organization set it up.
 */
async function organizationConnectorEnableShortcut(
  input: EnableCapabilityInput,
): Promise<{ commit: (db: Database) => Promise<CapabilityInstallation> } | null> {
  if (input.verifiedConnection) return null;
  const connector = (
    await listOrganizationConnectorsReachingWorkspace(input.db, input.workspaceId)
  ).find((candidate) => candidate.capabilityId === input.capabilityId);
  if (!connector) return null;
  const existing = await getCapabilityInstallation(
    input.db,
    input.workspaceId,
    connector.capabilityId,
  );
  if (existing && !isOrganizationConnectorOverride(existing)) return null;
  const ownSetup =
    (!!input.payload.connectionRef &&
      !isOwnSignInToOrganizationConnector(input.payload.connectionRef, connector)) ||
    Object.keys(input.payload.headers ?? {}).length > 0 ||
    Object.keys(input.payload.config ?? {}).length > 0 ||
    Object.keys(input.payload.metadata ?? {}).length > 0;
  if (ownSetup && !input.personalSetup) {
    if (connector.customDefinition)
      throw new HTTPException(409, {
        message:
          "Your organization set up this server. Turn it on here to use its setup, or ask an organization admin to change it.",
      });
    return null;
  }
  if (existing && input.personalSetup)
    throw new HTTPException(409, {
      message: "An admin turned this integration off; ask them to turn it back on",
    });
  return {
    commit: async (db: Database) => {
      if (existing)
        await restoreOrganizationConnectorInWorkspace(
          db,
          input.workspaceId,
          connector.capabilityId,
        );
      return organizationConnectorAsInstallation(connector, input.workspaceId);
    },
  };
}

/**
 * A person's own sign-in to an "each person signs in" organization connector:
 * a subject-scoped OAuth reference to the same provider, with no pinned
 * account, resources or host authority (what connecting your own account
 * sends). A shared workspace account is a setup of the workspace's own.
 */
function isOwnSignInToOrganizationConnector(
  ref: NonNullable<EnableCapabilityRequest["connectionRef"]>,
  connector: OrganizationConnectorRow,
): boolean {
  const login = organizationConnectorLogin(connector.config);
  // An auto-connect connector falls back to the same own sign-in.
  if (login !== "each_person" && login !== "auto_connect") return false;
  const organizationRef = installationConnectionRef(connector.config);
  return (
    !!organizationRef &&
    ref.subjectScope === "subject" &&
    ref.kind === "oauth2" &&
    !ref.connectionId &&
    ref.authoritySource !== "host" &&
    !ref.selectedResources &&
    canonicalDomain(ref.providerDomain) === canonicalDomain(organizationRef.providerDomain)
  );
}

/**
 * The stored logo for a workspace's own MCP server, from the icon it just
 * advertised during verification. Shared registry entries keep their curated
 * catalog logo.
 */
export async function workspaceMcpServerLogo(
  input: { settings: Settings; mcpServerLogoStorage?: McpServerLogoStorage | null | undefined },
  item: Pick<CapabilityCatalogItem, "source" | "endpointUrl">,
  serverInfo: unknown,
): Promise<string | null> {
  if (item.source !== "manual" || !item.endpointUrl || serverInfo === undefined) return null;
  return await storeMcpServerLogo({
    serverInfo,
    endpointUrl: item.endpointUrl,
    objectStorage: input.mcpServerLogoStorage,
    remoteFetchEnabled: input.settings.remoteImageFetchEnabled !== false,
    fetch: (url, init) =>
      pinnedFetch(url, init, input.settings, {
        label: "MCP server icon",
        requireHttpsOutsideLocalTest: true,
      }),
  });
}

async function validateVerifiedMcpConnection(
  input: EnableCapabilityInput,
  item: CapabilityCatalogItem,
) {
  const proof = input.verifiedConnection;
  const ref = input.payload.connectionRef;
  if (
    !proof ||
    !ref ||
    item.endpointUrl !== proof.endpointUrl ||
    ref.resource !== proof.endpointUrl
  )
    throw new HTTPException(409, { message: "MCP verification no longer matches the connection" });
  const connection = await getConnectionMetadata(
    input.db,
    input.workspaceId,
    proof.id,
    input.grant.subjectId,
  );
  if (
    !connection ||
    connection.version !== proof.version ||
    connection.status !== "active" ||
    connection.providerDomain !== ref.providerDomain ||
    connection.kind !== ref.kind ||
    connection.subjectId !== (ref.subjectScope === "subject" ? input.grant.subjectId : null) ||
    connection.metadata.mcpUrl !== proof.endpointUrl
  )
    throw new HTTPException(409, { message: "MCP connection changed after verification" });
}

/** A no-effect reconciliation is not a new acquisition. Validate ordinary
 * connection visibility before locking the installation, and compare actual
 * stored credentials rather than trusting caller-supplied identity hints. */
async function unchangedMcpInstallation(
  input: EnableCapabilityInput,
  item: CapabilityCatalogItem,
  requestedConfig: Record<string, unknown>,
): Promise<CapabilityInstallation | null> {
  const connectionRef = input.payload.connectionRef
    ? await validateMcpCapabilityConnectionRef(input, item, input.payload.connectionRef)
    : null;
  const existing = await withLockedCapabilityInstallation(
    input.db,
    input.workspaceId,
    item.id,
    (tx) => getCapabilityInstallation(tx, input.workspaceId, item.id),
  );
  if (!existing || existing.kind !== "mcp" || existing.status !== "active") return null;
  const {
    headerNames: _names,
    headersEncrypted: _encrypted,
    headers: _headers,
    ...storedConfig
  } = existing.config;
  const config = { ...requestedConfig, ...(connectionRef ? { connectionRef } : {}) };
  const { mcpConnectivity: _storedConnectivity, ...storedMetadata } = existing.metadata;
  const { mcpConnectivity: _requestedConnectivity, ...requestedMetadata } = input.payload.metadata;
  if (
    !isDeepStrictEqual(config, storedConfig) ||
    !isDeepStrictEqual(requestedMetadata, storedMetadata)
  )
    return null;
  const provided = normalizedMcpCredentialHeaders(input.payload.headers);
  if (provided) {
    const stored = await resolveMcpCredentialHeaders(
      { ...input, payload: { ...input.payload, headers: {} } },
      item,
    );
    if (!isDeepStrictEqual(provided, stored)) return null;
  }
  return existing;
}

export async function disableCapability(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
}): Promise<CapabilityInstallation> {
  const item = await requireCatalogItem(
    input.db,
    input.workspaceId,
    input.settings,
    input.capabilityId,
  );
  if (item.kind === "skill") {
    throw new HTTPException(409, {
      message: "Uninstall Skills through the Skill uninstall preview flow",
    });
  }
  if (item.kind === "api") {
    throw new HTTPException(409, {
      message: "Remove API Integrations through the Integration instance flow",
    });
  }
  if (item.kind === "plugin") {
    throw new HTTPException(409, {
      message: "Remove Plugins through the Plugin Package flow",
    });
  }

  if (item.source === "built_in" || item.source === "configured") {
    throw new HTTPException(409, {
      message:
        "built-in and configured capabilities are always available; remove them from configuration to disable them",
    });
  }
  if (!(await getCapabilityInstallation(input.db, input.workspaceId, item.id))) {
    // A connector only the organization serves here is turned off here by a
    // turned-off installation of the workspace's own, which wins (OR-11).
    const organization = (
      await listOrganizationConnectorsReachingWorkspace(input.db, input.workspaceId)
    ).some((connector) => connector.capabilityId === item.id);
    if (organization)
      return await turnOffOrganizationConnectorInWorkspace(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        capabilityId: item.id,
      });
    throw new HTTPException(409, {
      message: "capability is not currently enabled",
    });
  }
  return await disableCapabilityInstallation(input.db, input.workspaceId, item.id);
}
