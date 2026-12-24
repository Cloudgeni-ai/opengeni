import { CODEX_APPS_MCP_SERVER_ID } from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import type {
  CapabilityCatalogItem,
  CapabilityInstallation,
  CreateCapabilityCatalogItemRequest,
} from "@opengeni/contracts";
import {
  capabilityConnectEndpoint,
  capabilityConnectInputs,
} from "@opengeni/contracts/capability-connect-inputs";
import {
  canonicalMcpEndpointUrl,
  microsoftDynamicsAddressProblem,
  microsoftDynamicsProductForMcpUrl,
} from "@opengeni/contracts/microsoft-dynamics";
import {
  type Database,
  deleteWorkspaceCatalogItem,
  getCapabilityCatalogItem,
  getCapabilityInstallation,
  listCapabilityCatalogItems,
  listCapabilityInstallationInstallers,
  listOrganizationConnectorsReachingWorkspace,
  mcpServerIdForCapability,
  removeCapabilityInstallation,
  upsertCapabilityCatalogItem,
  withoutPreviousEndpointUrls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { buildCapabilityCatalog, requireCatalogItem } from "./catalog";
import { shortHash, slugify, uniqueTags } from "./catalog-values";
import { requireMemberIntegrationSetupAllowed } from "./enable";
import { nativeConnectionCapabilityRecommendations } from "./recommendations";

export async function createCatalogItem(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  payload: CreateCapabilityCatalogItemRequest;
  /**
   * The caller is a member, not an integration admin: they add a new server
   * and never change or shadow one that exists (a built-in, configured or
   * registry entry, or another workspace entry), and the server id is always
   * derived from the capability id. Their organization must let members turn
   * on integrations. See `INTEGRATION_SETUP_PERMISSION`.
   */
  memberCreate?: { settings: Settings } | undefined;
}): Promise<CapabilityCatalogItem> {
  // A connection a Connect card asked inputs for must follow the rule of the
  // entry that asked: its endpoint is the one those inputs name, never another.
  if (input.payload.connectFor !== undefined) {
    const declaring = connectInputsDeclaringEntry(input.payload.connectFor);
    const endpoint = declaring
      ? capabilityConnectEndpoint(
          declaring.surfaceType,
          input.payload.connectInputs ?? { endpointUrl: input.payload.endpointUrl ?? "" },
        )
      : null;
    if (!endpoint)
      throw new HTTPException(422, { message: "That entry doesn't take connection inputs." });
    if ("problem" in endpoint) throw new HTTPException(422, { message: endpoint.problem });
    // A member's add needs their organization's permission, even when the
    // connection is already here.
    if (input.memberCreate)
      await requireMemberIntegrationSetupAllowed(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
      });
    // The connection is already here (added before, or by someone else): it
    // is the result, so a repeated Connect never adds a second one.
    const existing = (await listCapabilityCatalogItems(input.db, input.workspaceId)).find(
      (candidate) =>
        candidate.workspaceId === input.workspaceId &&
        candidate.kind === "mcp" &&
        !candidate.stale &&
        candidate.endpointUrl === endpoint.endpointUrl,
    );
    if (existing) return existing;
    const { connectFor: _connectFor, connectInputs: _connectInputs, ...payload } = input.payload;
    input = { ...input, payload: { ...payload, endpointUrl: endpoint.endpointUrl } };
  }
  // A Dynamics environment address is stored as its MCP endpoint, so a pasted
  // browser address reaches the reviewed Microsoft Dynamics sign-in.
  if (input.payload.endpointUrl) {
    // An unreadable Dynamics address is refused, never stored as a server.
    const addressProblem = microsoftDynamicsAddressProblem(input.payload.endpointUrl);
    if (addressProblem) throw new HTTPException(422, { message: addressProblem });
    const endpointUrl = canonicalMcpEndpointUrl(input.payload.endpointUrl);
    if (endpointUrl !== input.payload.endpointUrl)
      input = { ...input, payload: { ...input.payload, endpointUrl } };
  }
  const id =
    input.payload.id?.trim() ||
    (await freeGeneratedCapabilityId(input.db, input.workspaceId, input.payload));

  if (id.startsWith("skill:")) {
    throw new HTTPException(422, {
      message: "Skills are installed through the Skill library or source import flow",
    });
  }
  if (id.startsWith("api:")) {
    throw new HTTPException(422, {
      message: "API Integrations are installed from typed Integration Definitions",
    });
  }
  if (id.startsWith("plugin:")) {
    throw new HTTPException(422, {
      message: "Plugins are installed through the Plugin Package flow",
    });
  }
  if (
    input.payload.kind === "mcp" &&
    (id === `mcp:${CODEX_APPS_MCP_SERVER_ID}` ||
      (typeof input.payload.metadata.mcpServerId === "string" &&
        input.payload.metadata.mcpServerId.trim() === CODEX_APPS_MCP_SERVER_ID))
  ) {
    throw new HTTPException(422, {
      message: `${CODEX_APPS_MCP_SERVER_ID} is reserved for the canonical Codex Apps service`,
    });
  }
  const source =
    input.payload.source === "built_in" ||
    input.payload.source === "library" ||
    input.payload.source === "configured" ||
    input.payload.source === "registry"
      ? "manual"
      : input.payload.source;
  if (input.memberCreate) {
    if (
      input.payload.metadata.mcpServerId !== undefined &&
      input.payload.metadata.mcpServerId !== mcpServerIdForCapability(id, {})
    )
      throw new HTTPException(403, { message: "Only an admin can choose a server's tool ID" });
    await requireMemberIntegrationSetupAllowed(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
    });
    const catalog = await buildCapabilityCatalog({
      db: input.db,
      workspaceId: input.workspaceId,
      settings: input.memberCreate.settings,
    });
    const existing =
      catalog.items.find((candidate) => candidate.id === id) ??
      (await getCapabilityCatalogItem(input.db, input.workspaceId, id));
    if (existing && !sameMemberCatalogEntry(existing, input.workspaceId, input.payload))
      throw new HTTPException(409, {
        message: "A connection with this ID already exists. Only an admin can change it.",
      });
    if (existing) return existing;
    // Nor may the new server take the tool ID another connection runs under.
    const serverId = mcpServerIdForCapability(id, {});
    if (
      catalog.items.some(
        (candidate) =>
          candidate.kind === "mcp" &&
          candidate.id !== id &&
          mcpServerIdForCapability(candidate.id, candidate.metadata) === serverId,
      ) ||
      input.memberCreate.settings.mcpServers.some((server) => server.id === serverId)
    )
      throw new HTTPException(409, {
        message: "A connection with this ID already exists. Only an admin can change it.",
      });
  } else {
    await assertNoSavedSignInMoves(input, id);
  }
  // A Dynamics environment signs in through its reviewed Microsoft profile,
  // as the person: record that with the entry so every card shows its sign-in
  // (not a server review) and connects the person's own account.
  const dynamicsEndpoint =
    input.payload.endpointUrl && microsoftDynamicsProductForMcpUrl(input.payload.endpointUrl)
      ? input.payload.endpointUrl
      : null;
  const metadata = {
    ...withoutPreviousEndpointUrls(input.payload.metadata),
    ...(dynamicsEndpoint ? { defaultConnectionOwnership: "personal" } : {}),
    ...(input.payload.kind === "mcp" &&
    input.payload.endpointUrl &&
    !input.payload.metadata.mcpServerId
      ? { mcpServerId: mcpServerIdForCapability(id, input.payload.metadata) }
      : {}),
  };
  const saved = await upsertCapabilityCatalogItem(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    id,
    kind: input.payload.kind,
    source,
    name: input.payload.name.trim(),
    description: input.payload.description?.trim() || null,
    category: input.payload.category.trim() || "custom",
    tags: uniqueTags(input.payload.tags),
    homepageUrl: input.payload.homepageUrl ?? null,
    endpointUrl: input.payload.endpointUrl ?? null,
    installUrl: input.payload.installUrl ?? null,
    authModel: input.payload.authModel?.trim() || null,
    // Not `mcpUrl`: that column is unique by (source, provider domain, MCP URL)
    // across workspaces, so a second workspace adding the same environment
    // would collide. Reads derive it from `endpointUrl`.
    ...(dynamicsEndpoint
      ? {
          authKind: "oauth2" as const,
          providerDomain: new URL(dynamicsEndpoint).hostname,
        }
      : {}),
    metadata,
    ...(input.memberCreate ? { createOnly: true } : {}),
  });
  // Another request created this id first: a member never rewrites it.
  if (input.memberCreate && !sameMemberCatalogEntry(saved, input.workspaceId, input.payload))
    throw new HTTPException(409, {
      message: "A connection with this ID already exists. Only an admin can change it.",
    });
  return saved;
}

/** An existing entry a member's add request may return as its own result: the
 * same workspace's MCP server at the same address. */
function sameMemberCatalogEntry(
  existing: CapabilityCatalogItem,
  workspaceId: string,
  payload: CreateCapabilityCatalogItemRequest,
): boolean {
  return (
    existing.workspaceId === workspaceId &&
    existing.kind === payload.kind &&
    existing.endpointUrl === (payload.endpointUrl ?? null)
  );
}

/**
 * A custom MCP server added in this workspace (`POST …/capabilities`): its
 * own catalog entry, not a reviewed, registry, built-in or configured one,
 * not a server a plugin brings (removed with its plugin), and not one the
 * organization serves here (managed in its settings, turned off here instead).
 */
export function isWorkspaceCustomMcpServer(
  item: Pick<CapabilityCatalogItem, "kind" | "workspaceId" | "source" | "provenance" | "metadata">,
  workspaceId: string,
): boolean {
  return (
    item.kind === "mcp" &&
    item.workspaceId === workspaceId &&
    item.source !== "built_in" &&
    item.source !== "configured" &&
    item.provenance !== "plugin_configured_mcp" &&
    item.metadata.pluginInstallationId === undefined &&
    item.metadata.organizationConnector === undefined
  );
}

/**
 * Whether the caller may remove each custom MCP server that is set up in the
 * workspace: integration admins remove any, a member only one they turned on
 * that is still on. False for everything else.
 */
export async function customMcpServerRemovability(input: {
  db: Database;
  workspaceId: string;
  items: readonly CapabilityCatalogItem[];
  canRemove: (installerSubjectId: string | null) => boolean;
  admin: boolean;
}): Promise<(item: CapabilityCatalogItem) => boolean> {
  const installers = await listCapabilityInstallationInstallers(input.db, input.workspaceId);
  return (item) => {
    if (!isWorkspaceCustomMcpServer(item, input.workspaceId)) return false;
    const installation = installers.get(item.id);
    // Never set up here (its first Connect failed, say): only its entry is
    // left, and whoever may remove a server an admin added removes it.
    if (!installation) return input.canRemove(null);
    if (input.admin) return true;
    return installation.status === "active" && input.canRemove(installation.installedBySubjectId);
  };
}

/**
 * Removes a custom MCP server from the workspace: its installation goes, so
 * it is no longer on, and anyone who may turn integrations on can add it
 * again (becoming its installer). Its catalog entry stays, so it keeps its
 * address and an admin's tool rules. With `memberRemoval` (the caller lacks
 * `capabilities:manage`) only the person who turned it on removes it, while
 * it is on; the check runs in the removal transaction.
 */
export async function removeCustomMcpServer(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
  subjectId: string;
  memberRemoval?: boolean;
}): Promise<CapabilityInstallation> {
  const item = await requireRemovableCustomMcpServer(input);
  const removed = await removeCapabilityInstallation(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    capabilityId: item.id,
    subjectId: input.subjectId,
    ...(input.memberRemoval ? { memberRemoval: true } : {}),
  });
  if (!removed) throw new HTTPException(409, { message: "capability is not currently enabled" });
  return removed;
}

/**
 * Deletes a custom MCP server added in this workspace: its catalog entry and,
 * if it was set up here, its installation. This is how a server that never
 * connected (its first Connect failed, say), which has no installation to
 * remove, leaves the workspace. Connected accounts are kept. Integration
 * admins only; the route checks that.
 */
export async function deleteCustomMcpServer(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
}): Promise<void> {
  const item = await requireRemovableCustomMcpServer(input);
  const deleted = await deleteWorkspaceCatalogItem(input.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    capabilityId: item.id,
  });
  if (!deleted) throw new HTTPException(404, { message: "capability not found" });
}

async function requireRemovableCustomMcpServer(input: {
  db: Database;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
}): Promise<CapabilityCatalogItem> {
  const item = await requireCatalogItem(
    input.db,
    input.workspaceId,
    input.settings,
    input.capabilityId,
  );
  if (!isWorkspaceCustomMcpServer(item, input.workspaceId))
    throw new HTTPException(409, {
      message: "Only a custom MCP server added in this workspace is removed here",
    });
  // The organization serving the same server here would take its place.
  if (
    (await listOrganizationConnectorsReachingWorkspace(input.db, input.workspaceId)).some(
      (connector) => connector.capabilityId === item.id,
    )
  )
    throw new HTTPException(409, {
      message: "Your organization serves this server here; turn it off instead",
    });
  return item;
}

/**
 * The native catalog entry with this id, when its Connect card asks for
 * connect-time inputs. Every native entry is considered, whatever this
 * deployment offers, because only the entry's own rule is applied here.
 */
function connectInputsDeclaringEntry(capabilityId: string): CapabilityCatalogItem | null {
  return (
    nativeConnectionCapabilityRecommendations({
      connectedMachines: true,
      personalGitHub: true,
      microsoftDynamics: true,
    }).find(
      (candidate) =>
        candidate.id === capabilityId && capabilityConnectInputs(candidate.surfaceType) !== null,
    ) ?? null
  );
}

/**
 * Adding an entry again edits it. An edit may not carry a saved sign-in to
 * another address: `changeWorkspaceConnectorAddress` does, and asks the admin
 * first. A key whose scheme, host and port stay goes along as before.
 */
async function assertNoSavedSignInMoves(
  input: { db: Database; workspaceId: string; payload: CreateCapabilityCatalogItemRequest },
  id: string,
): Promise<void> {
  const next = input.payload.endpointUrl;
  if (input.payload.kind !== "mcp" || !next) return;
  const existing = await getCapabilityCatalogItem(input.db, input.workspaceId, id);
  if (existing?.workspaceId !== input.workspaceId || !existing.endpointUrl) return;
  if (existing.endpointUrl === next) return;
  const config = (await getCapabilityInstallation(input.db, input.workspaceId, id))?.config ?? {};
  const keepsKeyHost =
    URL.canParse(existing.endpointUrl) &&
    new URL(existing.endpointUrl).origin === new URL(next).origin;
  if (config.connectionRef || (config.headerNames && !keepsKeyHost))
    throw new HTTPException(409, {
      message:
        "This server has a saved sign-in. Change its address instead, which asks what happens to the sign-in.",
    });
}

/**
 * The generated id of a new entry. A server that moved keeps the id its first
 * address gave it, so adding another server at that address gets its own.
 */
async function freeGeneratedCapabilityId(
  db: Database,
  workspaceId: string,
  payload: CreateCapabilityCatalogItemRequest,
): Promise<string> {
  for (let salt = 0; ; salt += 1) {
    const id = generatedCapabilityId(payload, salt);
    if (payload.kind !== "mcp" || !payload.endpointUrl) return id;
    const existing = await getCapabilityCatalogItem(db, workspaceId, id);
    if (existing?.workspaceId !== workspaceId || existing.endpointUrl === payload.endpointUrl)
      return id;
  }
}

function generatedCapabilityId(payload: CreateCapabilityCatalogItemRequest, salt = 0): string {
  const source = [
    payload.kind,
    payload.name,
    payload.endpointUrl ?? payload.installUrl ?? payload.homepageUrl ?? "",
    ...(salt ? [salt] : []),
  ].join(":");
  return `${payload.kind}:${slugify(payload.name)}-${shortHash(source)}`;
}

/**
 * A custom organization server's capability id: from its name and endpoint,
 * so adding the same server again (after removing it) gives the same tool
 * names, and marked as the organization's so it can't take a workspace's id.
 */
export function organizationCustomCapabilityId(
  definition: { name: string; endpointUrl: string },
  /** Another server that moved away from this address already has the plain id. */
  salt = 0,
): string {
  return `mcp:organization-${slugify(definition.name)}-${shortHash(`organization:mcp:${definition.name}:${definition.endpointUrl}${salt ? `:${salt}` : ""}`)}`;
}
