import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import { otherSignInHost } from "@opengeni/contracts/service-domains";
import type { CapabilityCatalogItem, ConnectionMetadata, SkillUninstallPreview } from "../../types";
import type { ConnectAction } from "./capability-detail-sheet";
import {
  apiKeyConnectionRef,
  catalogConnectionAccountSelection,
  capabilityConnectPlan,
  connectionToReuseForApiKey,
  createInputFromCatalogItem,
} from "../../lib/capabilities";
import {
  beginIntegrationConnect,
  integrationClassFromDomain,
  integrationConnectErrorOutcome,
  type IntegrationClass,
  type IntegrationConnectMethod,
} from "../../lib/integration-connect-analytics";
import { beginDriveConnect, DRIVE_MCP_URL } from "../../lib/drive-connect-return";
import { startMcpOAuthWithTimeout } from "../../lib/mcp-oauth";
import { toast } from "../../lib/toast";
import { turnOnOwnLoginHere } from "./own-login-turned-on";

type PerformCapabilityActionOptions = Parameters<typeof performCapabilityActionUntracked>[0];

const CONNECT_JOURNEY_METHODS: Partial<Record<ConnectAction["type"], IntegrationConnectMethod>> = {
  oauth: "oauth",
  reconnect_oauth: "oauth",
  add_oauth_account: "oauth",
  social_oauth: "oauth",
  fiken_oauth: "oauth",
  api_key: "api_key",
  reconnect_api_key: "api_key",
  fiken_api_token: "api_key",
};

/** The closed provider class of a catalog connect, never its domain or id. */
function connectJourneyClass(item: CapabilityCatalogItem, action: ConnectAction): IntegrationClass {
  if (action.type === "social_oauth") return action.provider === "x" ? "x" : "other";
  if (action.type === "fiken_oauth" || action.type === "fiken_api_token") return "other";
  const plan = capabilityConnectPlan(item);
  return integrationClassFromDomain(
    ("providerDomain" in plan ? plan.providerDomain : null) ||
      item.connectionRef?.providerDomain ||
      item.mcpUrl ||
      item.endpointUrl,
  );
}

/**
 * One connection lifecycle for catalog sheets and conversation cards, with
 * the consent-gated connect journey around every credential or OAuth action.
 * False when the person chose not to go on to the sign-in page.
 */
export async function performCapabilityAction(
  options: PerformCapabilityActionOptions,
  action: ConnectAction,
): Promise<boolean> {
  const method = CONNECT_JOURNEY_METHODS[action.type];
  if (!method) {
    await performCapabilityActionUntracked(options, action);
    return true;
  }
  const journey = beginIntegrationConnect(connectJourneyClass(options.item, action), method);
  const { confirmSignIn } = options;
  let redirected = false;
  let declined = false;
  try {
    await performCapabilityActionUntracked(
      {
        ...options,
        ...(confirmSignIn
          ? {
              confirmSignIn: async (host: string) => {
                declined = !(await confirmSignIn(host));
                return !declined;
              },
            }
          : {}),
        redirect: (url) => {
          redirected = true;
          // An exact-return Connect redirect comes back without outcome parameters.
          journey.redirecting({
            returnsWithOutcome: !(action.type === "social_oauth" && options.connectReturnUrl),
          });
          options.redirect(url);
        },
      },
      action,
    );
    if (declined) journey.finish("cancelled");
    else if (!redirected) journey.finish("connected");
    return !declined;
  } catch (error) {
    journey.finish(integrationConnectErrorOutcome(error));
    throw error;
  }
}

/** The organization connector behind an item that connects people automatically. */
export function autoConnectOrganizationConnectorId(item: CapabilityCatalogItem): string | null {
  const connector = item.metadata.organizationConnector;
  if (item.lifecycle.managedBy !== "organization" || !connector || typeof connector !== "object")
    return null;
  const { id, login } = connector as { id?: unknown; login?: unknown };
  return login === "auto_connect" && typeof id === "string" ? id : null;
}

/** Connects the viewer without a sign-in screen; false when the app refused or it failed. */
async function connectedAutomatically({
  client,
  workspaceId,
  item,
}: {
  client: ChatClient<OpenGeniBrowserClient>;
  workspaceId: string;
  item: CapabilityCatalogItem;
}): Promise<boolean> {
  const connectorId = autoConnectOrganizationConnectorId(item);
  if (!connectorId) return false;
  try {
    const result = await client.connectWorkspaceOrganizationConnector(workspaceId, connectorId);
    return result.status === "connected";
  } catch {
    return false;
  }
}

/** One connection lifecycle for catalog sheets and conversation cards. The caller
 * resolves the live item and owns busy/error state; credentials never enter chat. */
async function performCapabilityActionUntracked(
  {
    client,
    workspaceId,
    item,
    registry = false,
    connections,
    canManageSkills,
    refresh,
    onRuntimeChanged,
    onComplete,
    onSkillRemoval,
    returnPathFor,
    connectReturnUrl,
    confirmSignIn,
    redirect,
  }: {
    client: ChatClient<OpenGeniBrowserClient>;
    workspaceId: string;
    item: CapabilityCatalogItem;
    registry?: boolean | undefined;
    connections: ConnectionMetadata[] | null;
    canManageSkills: boolean;
    refresh: () => Promise<unknown>;
    onRuntimeChanged: () => void;
    onComplete: () => void | Promise<void>;
    onSkillRemoval: (value: {
      item: CapabilityCatalogItem;
      preview: SkillUninstallPreview;
    }) => void;
    returnPathFor: (id: string) => string;
    /** Exact-return Connect surfaces; conversation cards retain their native
     * callback parameters for completing session tool selection. */
    connectReturnUrl?: string | undefined;
    /** Asked before a new connection signs in on another site than its server's. */
    confirmSignIn?: ((host: string) => Promise<boolean>) | undefined;
    redirect: (url: string) => void;
  },
  action: ConnectAction,
): Promise<void> {
  if (action.item !== item) throw new Error("The selected capability changed. Review it again.");
  async function redirectToNewSignIn(serverUrl: string | null | undefined, url: string) {
    const host = serverUrl ? otherSignInHost(serverUrl, url) : null;
    if (host && confirmSignIn && !(await confirmSignIn(host))) return;
    redirect(url);
  }
  async function persistIfRegistry(candidate: CapabilityCatalogItem, fromRegistry: boolean) {
    return fromRegistry
      ? client.createCapability(workspaceId, createInputFromCatalogItem(candidate))
      : candidate;
  }
  // The plan is derived from the current catalog/registry item (it carries
  // authKind/mcpUrl/providerDomain); connect calls use the persisted id.
  const plan = capabilityConnectPlan(item);
  if ((action.type === "api_key" || action.type === "reconnect_api_key") && connections === null) {
    throw new Error(
      "Existing connections could not be checked. Refresh and retry before saving credentials.",
    );
  }

  // The built-in Drive action uses a server-owned Connect provider identity.
  // Custom MCP requests continue through the generic OAuth route below.
  if (
    ["oauth", "add_oauth_account", "reconnect_oauth"].includes(action.type) &&
    (item.mcpUrl ?? item.endpointUrl) === DRIVE_MCP_URL
  ) {
    if (!("ownership" in action) || action.ownership !== "personal")
      throw new Error("Google Drive connections must be personal-owned.");
    const persisted = await persistIfRegistry(item, registry);
    const target = new URL(returnPathFor(persisted.id), connectReturnUrl ?? window.location.href);
    const authorizationUrl = await beginDriveConnect({
      client,
      workspaceId,
      itemId: persisted.id,
      returnUrl: target.toString(),
      ...(action.type === "reconnect_oauth" && action.connectionId
        ? { reconnectAccountId: action.connectionId }
        : {}),
      ...(action.type === "reconnect_oauth" && action.connectionWorkspaceId
        ? { connectionWorkspaceId: action.connectionWorkspaceId }
        : {}),
      storage: window.sessionStorage,
    });
    redirect(authorizationUrl);
    return;
  }

  if (action.type === "install_skill") {
    if (!canManageSkills) {
      throw new Error("You need permission to manage workspace documents to install Skills.");
    }
    const libraryId = metadataString(item.metadata.libraryId);
    const expectedVersion = metadataString(item.metadata.version);
    const expectedContentSha256 = metadataString(item.metadata.contentSha256);
    if (!libraryId || !expectedVersion || !expectedContentSha256) {
      throw new Error(
        "This Skill is missing its reviewed library identity. Refresh and try again.",
      );
    }
    const installationVersion = installedSkillVersion(item);
    const installed = await client.installLibrarySkill(workspaceId, libraryId, {
      expectedVersion,
      expectedContentSha256,
      ...(installationVersion !== null ? { expectedInstallationVersion: installationVersion } : {}),
    });
    await refresh();
    onRuntimeChanged();
    if (installed.skillReceipt?.outcome === "pending") {
      throw new Error("This Skill is awaiting review and has not been activated.");
    }
    await onComplete();
    toast.success(item.enabled ? `Updated ${item.name}` : `Installed ${item.name}`, {
      description:
        installed.skillReceipt?.outcome === "preserved"
          ? "Your customized Skill was preserved."
          : `Pinned to reviewed Skill version ${expectedVersion}.`,
    });
    return;
  }

  if (action.type === "remove_skill") {
    if (!canManageSkills) {
      throw new Error("Workspace administrator permission is required to remove Skills.");
    }
    const preview = await client.previewSkillUninstall(workspaceId, item.id);
    if (!preview.installed || preview.installationVersion === null || !preview.directOwner) {
      throw new Error("This Skill is no longer directly installed. Refresh and try again.");
    }
    onSkillRemoval({ item, preview });
    return;
  }

  if (action.type === "disconnect") {
    if (item.kind !== "mcp" || !item.actions.includes("disconnect")) {
      throw new Error(`${item.name} must be managed through its dedicated controls.`);
    }
    await client.disableCapability(workspaceId, item.id);
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Turned off ${item.name} for this workspace`, {
      description: "Connected accounts are kept.",
    });
    return;
  }

  if (action.type === "remove_server") {
    if (item.canRemove !== true) {
      throw new Error(`Ask a workspace admin to remove ${item.name}.`);
    }
    // A server that is not on (one that never connected, say) has nothing to
    // turn off: its entry is deleted instead.
    if (item.enabled) await client.removeCapabilityInstallation(workspaceId, item.id);
    else await client.deleteCustomMcpServer(workspaceId, item.id);
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Removed ${item.name}`, { description: "Connected accounts are kept." });
    return;
  }

  if (action.type === "social_oauth" && plan.mode === "social_oauth") {
    if (connectReturnUrl) {
      const response = await client.beginConnect(workspaceId, {
        providerId: action.provider,
        ownership: action.ownership,
        returnUrl: connectReturnUrl,
        idempotencyKey: crypto.randomUUID(),
      });
      if (response.nextAction.type !== "authorize") {
        throw new Error("The provider did not return an authorization link.");
      }
      redirect(response.nextAction.url);
      return;
    }
    const returnPath = returnPathFor(item.id);
    const response = await client.startSocialOAuth(workspaceId, {
      provider: action.provider,
      ownership: action.ownership,
      returnPath,
    });
    if (!response.authorizationUrl) {
      throw new Error("The provider did not return an authorization link.");
    }
    redirect(response.authorizationUrl);
    return;
  }

  if (action.type === "disconnect_social") {
    await client.disconnectSocialConnection(workspaceId, action.connectionId);
    await refresh();
    await onComplete();
    toast.success(`Disconnected ${item.name}`);
    return;
  }

  // First-party Fiken connect / token replacement. The install route
  // verifies the token against Fiken before storing it, so a bad paste
  // fails here with a specific message instead of at first tool use.
  if (action.type === "fiken_api_token") {
    await client.installFikenConnection(workspaceId, {
      apiToken: action.apiToken,
      ...(action.connectionId ? { connectionId: action.connectionId } : {}),
    });
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Connected ${item.name}`);
    return;
  }

  // Full-page redirect into Fiken's consent screen; the API callback
  // stores the workspace connection and returns to this page with a
  // `fiken` query param handled by the return effect below.
  if (action.type === "fiken_oauth") {
    const response = await client.startFikenOAuth(workspaceId, {
      returnPath: returnPathFor(item.id),
      ...(action.connectionId ? { connectionId: action.connectionId } : {}),
    });
    if (!response.authorizationUrl) {
      throw new Error("Fiken did not return an authorization link.");
    }
    redirect(response.authorizationUrl);
    return;
  }

  if (action.type === "fiken_disconnect") {
    await client.deleteConnection(workspaceId, action.connectionId);
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Disconnected ${item.name}`);
    return;
  }

  // Reconnect an already-enabled item whose credential lapsed. When the
  // connection row survives, OAuth reuses it (pass connectionId) and the
  // return handler just refreshes; when it was deleted (null id), OAuth
  // mints a fresh row and the return handler re-enables against it. API-key
  // reactivates the surviving row in place, or mints + re-enables if gone.
  if (action.type === "reconnect_oauth") {
    // An organization connector that connects people automatically connects
    // them here at once; when the app refuses, they sign in as usual.
    if (
      action.ownership === "personal" &&
      !action.connectionId &&
      (await connectedAutomatically({ client, workspaceId, item }))
    ) {
      await refresh();
      onRuntimeChanged();
      await onComplete();
      toast.success(`Connected ${item.name}`);
      return;
    }
    // Trust the installation's connectionRef.kind (the sheet already chose this
    // branch from it), not the catalog plan - on drift plan.mode can read
    // "enable", so fall back to the ref's domain and the item's own MCP URL.
    const providerDomain =
      plan.mode === "oauth" ? plan.providerDomain : (item.connectionRef?.providerDomain ?? null);
    const mcpUrl = plan.mode === "oauth" ? plan.mcpUrl : (item.mcpUrl ?? item.endpointUrl ?? null);
    const returnPath = returnPathFor(item.id);
    const response = await startMcpOAuthWithTimeout(
      client,
      action.connectionWorkspaceId ?? workspaceId,
      {
        ...(mcpUrl ? { mcpUrl } : {}),
        ...(providerDomain ? { providerDomain } : {}),
        // Reuse the existing row when it survives; a null id means the row was
        // deleted, so OAuth mints a fresh connection and the return handler
        // re-enables against it.
        ...(action.connectionId ? { connectionId: action.connectionId } : {}),
        ownership: action.ownership,
        // The callback finishes setup here; an account kept in another
        // workspace is signed in there, and this page finishes it.
        ...(action.connectionWorkspaceId ? {} : { capabilityId: item.id }),
        returnPath,
      },
    );
    if (!response.authorizationUrl) {
      throw new Error("The provider did not return an authorization link.");
    }
    if (action.connectionId) redirect(response.authorizationUrl);
    else await redirectToNewSignIn(mcpUrl, response.authorizationUrl);
    return;
  }

  if (action.type === "add_oauth_account") {
    const providerDomain =
      plan.mode === "oauth" ? plan.providerDomain : (item.connectionRef?.providerDomain ?? null);
    const mcpUrl = plan.mode === "oauth" ? plan.mcpUrl : (item.mcpUrl ?? item.endpointUrl ?? null);
    if (!mcpUrl) throw new Error(`${item.name} has no sign-in endpoint.`);
    const response = await startMcpOAuthWithTimeout(client, workspaceId, {
      mcpUrl,
      ...(providerDomain ? { providerDomain } : {}),
      newAccount: true,
      ownership: action.ownership,
      capabilityId: item.id,
      returnPath: returnPathFor(item.id),
    });
    if (!response.authorizationUrl) {
      throw new Error("The provider did not return an authorization link.");
    }
    await redirectToNewSignIn(mcpUrl, response.authorizationUrl);
    return;
  }

  if (action.type === "remove_connection") {
    // The account's own workspace owns the row (a personal account can come
    // from another workspace); the API re-checks ownership and permission.
    await client.deleteConnection(action.connection.workspaceId, action.connection.id);
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Removed the ${item.name} account`);
    return;
  }

  if (action.type === "turn_on_here") {
    // The same standing grant as the account list's switch; the API checks
    // that the account is the caller's own.
    await turnOnOwnLoginHere(client, workspaceId, action.connection);
    await refresh();
    onRuntimeChanged();
    await onComplete();
    return;
  }

  if (action.type === "rename_connection") {
    // The account's own workspace owns the row, as for removal. A rename
    // changes only the name people and agents see when the service can't
    // say which account it is.
    await client.updateConnection(action.connection.workspaceId, action.connection.id, {
      label: action.label,
    });
    await refresh();
    await onComplete();
    toast.success(action.label ? "Account renamed" : "Account name removed");
    return;
  }

  if (action.type === "reconnect_api_key") {
    if (action.connectionId) {
      // The existing row went inactive - rewrite its credential and
      // reactivate it in place; the installation ref already points at it. A
      // personal account lives in the workspace it was added in.
      await client.updateConnection(
        action.connectionWorkspaceId ?? workspaceId,
        action.connectionId,
        {
          credential: { headers: action.headers },
          status: "active",
        },
      );
    } else {
      // The row was deleted - mint a fresh connection and re-enable the
      // installation against it (enable upserts the installation config). Domain
      // comes from the plan, or the installation's ref when the catalog drifted.
      const providerDomain =
        plan.mode === "api_key" ? plan.providerDomain : (item.connectionRef?.providerDomain ?? "");
      const connection = await client.createConnection(workspaceId, {
        providerDomain,
        kind: "api_key",
        ownership: action.ownership,
        credential: { headers: action.headers },
      });
      await client.enableCapability(workspaceId, item.id, {
        connectionRef: apiKeyConnectionRef(
          action.ownership,
          connection.id,
          connection.providerDomain,
          catalogConnectionAccountSelection(item),
        ),
      });
    }
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Reconnected ${item.name}`);
    return;
  }

  if (item.kind !== "mcp") {
    throw new Error(`${item.name} must be installed through its dedicated controls.`);
  }
  const persisted = await persistIfRegistry(item, registry);

  if (action.type === "oauth" && plan.mode === "oauth") {
    const returnPath = returnPathFor(persisted.id);
    const response = await startMcpOAuthWithTimeout(client, workspaceId, {
      ...(plan.mcpUrl ? { mcpUrl: plan.mcpUrl } : {}),
      ...(plan.providerDomain ? { providerDomain: plan.providerDomain } : {}),
      ownership: action.ownership,
      // The callback turns the capability on, so setup is done even when no
      // page loads after the sign-in (a closed tab, the desktop app).
      capabilityId: persisted.id,
      returnPath,
    });
    if (!response.authorizationUrl) {
      throw new Error("The provider did not return an authorization link.");
    }
    // Full-page redirect into the provider's consent screen; we return to
    // returnPath and resume in the OAuth-return effect below.
    await redirectToNewSignIn(plan.mcpUrl, response.authorizationUrl);
    return;
  }

  if (action.type === "api_key" && plan.mode === "api_key") {
    // Reuse only a connection with the selected ownership rather than creating
    // a duplicate on retry; workspace and personal rows never cross-reuse.
    const reuseId = connectionToReuseForApiKey(
      item,
      connections ?? [],
      plan.providerDomain,
      action.ownership,
    );
    const label = action.label?.trim() || null;
    const connection = reuseId
      ? await client.updateConnection(workspaceId, reuseId, {
          credential: { headers: action.headers },
          status: "active",
        })
      : await client.createConnection(workspaceId, {
          providerDomain: plan.providerDomain,
          kind: "api_key",
          ownership: action.ownership,
          credential: { headers: action.headers },
          ...(label ? { label } : {}),
        });
    // A rename goes on its own request; it never rides with a credential.
    if (reuseId && label) await client.updateConnection(workspaceId, reuseId, { label });
    // Build the enable ref from the connection row the API returns, never the
    // catalog domain - the API may canonicalize providerDomain, and the row
    // is the authoritative match the enable path validates against.
    await client.enableCapability(workspaceId, persisted.id, {
      connectionRef: apiKeyConnectionRef(
        action.ownership,
        connection.id,
        connection.providerDomain,
        catalogConnectionAccountSelection(item),
      ),
    });
    await refresh();
    onRuntimeChanged();
    await onComplete();
    toast.success(`Connected and enabled ${persisted.name}`);
    return;
  }

  // A stale form must not fall through from a credentialed action to enable.
  if (action.type !== "enable" || plan.mode !== "enable") {
    throw new Error(
      "The connection requirements changed. Close this form and review the current setup.",
    );
  }
  // Plain enable (no credentials).
  await client.enableCapability(workspaceId, persisted.id);
  await refresh();
  if (persisted.kind === "mcp") onRuntimeChanged();
  await onComplete();
  toast.success(`Enabled ${persisted.name}`);
}

function metadataString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function installedSkillVersion(item: CapabilityCatalogItem): number | null {
  const installedSkill = item.metadata.installedSkill;
  if (!installedSkill || typeof installedSkill !== "object" || Array.isArray(installedSkill)) {
    return null;
  }
  const value = (installedSkill as Record<string, unknown>).installationVersion;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}
