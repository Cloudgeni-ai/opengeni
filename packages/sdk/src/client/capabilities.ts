import type {
  CapabilityCatalogItem,
  CapabilityCatalogResponse,
  CapabilityInstallation,
  ChangeConnectorAddressRequest,
  ChangeConnectorAddressResponse,
  ConnectorToolPermissionsResponse,
  CreateCapabilityCatalogItemRequest,
  DiscoverMcpCapabilitiesResponse,
  EnableCapabilityRequest,
  RemoveCapabilityInstallationResponse,
  SessionMcpToolPermissionsResponse,
  UpdateConnectorToolPermissionsRequest,
  UpdateSessionMcpToolPermissionsRequest,
} from "../types";
import { BrowsersApi } from "./browsers";
import { readBoundedResponseBytes } from "./downloads";
import type { OpenGeniRequestOptions } from "./options";

/** The capability catalog, connector tool permissions and MCP discovery. @internal */
export class CapabilitiesApi extends BrowsersApi {
  async listCapabilities(workspaceId: string): Promise<CapabilityCatalogResponse> {
    return await this.requestJson<CapabilityCatalogResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities`,
    );
  }

  /** Add a manual capability catalog item (e.g. a remote MCP server). */
  async createCapability(
    workspaceId: string,
    request: CreateCapabilityCatalogItemRequest,
  ): Promise<CapabilityCatalogItem> {
    return await this.requestJson<CapabilityCatalogItem>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities`,
      request,
    );
  }

  getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConnectorToolPermissionsResponse>;
  getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options?: {
      signal?: AbortSignal;
      connectionId?: string;
      instanceKey?: string;
    },
  ): Promise<ConnectorToolPermissionsResponse>;
  async getConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    options: {
      signal?: AbortSignal;
      connectionId?: string;
      instanceKey?: string;
    } = {},
  ): Promise<ConnectorToolPermissionsResponse> {
    const query = new URLSearchParams();
    if (options.connectionId) query.set("connectionId", options.connectionId);
    if (options.instanceKey) query.set("instanceKey", options.instanceKey);
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/tool-permissions${query.size ? `?${query}` : ""}`,
      undefined,
      {},
      options,
    );
  }

  async updateConnectorToolPermissions(
    workspaceId: string,
    capabilityId: string,
    request: UpdateConnectorToolPermissionsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ saved: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/tool-permissions`,
      request,
      {},
      options,
    );
  }

  /**
   * Read the workspace's saved Allow/Ask/Block rules for a session MCP server
   * this host attaches (same `id` and exact `url` as in `mcpServers`).
   */
  async getSessionMcpToolPermissions(
    workspaceId: string,
    server: { serverId: string; url: string },
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionMcpToolPermissionsResponse> {
    const query = new URLSearchParams({
      serverId: server.serverId,
      url: server.url,
    });
    return await this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/session-mcp-tool-permissions?${query}`,
      undefined,
      {},
      options,
    );
  }

  /**
   * Set or reset Allow/Ask/Block for a session MCP server's default or named
   * tools. Requires `capabilities:manage`; agents and service principals are
   * refused. Rules apply from each session's next attempt.
   */
  async updateSessionMcpToolPermissions(
    workspaceId: string,
    request: UpdateSessionMcpToolPermissionsRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ saved: boolean }> {
    return await this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/session-mcp-tool-permissions`,
      request,
      {},
      options,
    );
  }

  async enableCapability(
    workspaceId: string,
    capabilityId: string,
    request: EnableCapabilityRequest = {},
  ): Promise<CapabilityInstallation> {
    return await this.requestJson<CapabilityInstallation>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/enable`,
      request,
    );
  }

  async disableCapability(
    workspaceId: string,
    capabilityId: string,
  ): Promise<CapabilityInstallation> {
    return await this.requestJson<CapabilityInstallation>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/disable`,
    );
  }

  /**
   * Remove a custom MCP server added in this workspace, so it is no longer
   * on; anyone who may turn integrations on can add it again. Integration
   * admins remove any; a member only one they turned on, while it is on
   * (otherwise 403 `capabilities:manage`). See `canRemove` on catalog items.
   */
  async removeCapabilityInstallation(
    workspaceId: string,
    capabilityId: string,
  ): Promise<RemoveCapabilityInstallationResponse> {
    return await this.requestJson<RemoveCapabilityInstallationResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/installation`,
    );
  }

  /**
   * Delete a custom MCP server added in this workspace: its catalog entry and,
   * if it was set up here, its installation. This removes a server that never
   * connected, which `removeCapabilityInstallation` cannot. Connected accounts
   * are kept. Integration admins only (otherwise 403 `capabilities:manage`);
   * `canRemove` on a catalog item that is not on says whether the viewer may.
   */
  async deleteCustomMcpServer(workspaceId: string, capabilityId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}`,
    );
  }

  /**
   * Move a custom MCP server added in this workspace to another address in
   * place. It stays the same connector: its tool names, tool choices and chats
   * are kept, and the new address is checked before anything is saved. A saved
   * key goes to a new host, and a shared OAuth sign-in to any new address, only
   * with `keepSavedSignIn`; `headers` sends a new key instead. Integration
   * admins only (otherwise 403 `capabilities:manage`).
   */
  async changeConnectorAddress(
    workspaceId: string,
    capabilityId: string,
    request: ChangeConnectorAddressRequest,
  ): Promise<ChangeConnectorAddressResponse> {
    return await this.requestJson<ChangeConnectorAddressResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/${encodeURIComponent(capabilityId)}/address`,
      request,
    );
  }

  /** Search the official MCP registry for installable capabilities. */
  async discoverMcpCapabilities(
    workspaceId: string,
    options: { query?: string; limit?: number } = {},
  ): Promise<DiscoverMcpCapabilitiesResponse> {
    return await this.requestJson<DiscoverMcpCapabilitiesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/mcp-registry`,
      undefined,
      {
        ...(options.query !== undefined ? { query: options.query } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
      },
    );
  }

  async discoverPlugins(
    workspaceId: string,
    options: {
      id?: string;
      query?: string;
      provider?: string;
      offset?: number;
    } = {},
  ): Promise<import("@opengeni/contracts").PluginDiscoveryPage> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/plugins`,
      undefined,
      {
        ...(options.id ? { id: options.id } : {}),

        ...(options.query ? { query: options.query } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.offset !== undefined ? { offset: String(options.offset) } : {}),
      },
    );
  }

  async inspectMcpAuthentication(
    workspaceId: string,
    url: string,
  ): Promise<{
    kind: "oauth2" | "none" | "unknown";
    message?: string;
  }> {
    return await this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/capabilities/discovery/mcp-auth`,
      { url },
    );
  }

  /** Public, immutably-cached URL for a catalog item's logo, or null when the item has none. */
  catalogAssetUrl(logoAssetPath: string | null): string | null {
    return logoAssetPath ? `${this.baseUrl}/v1/${logoAssetPath}` : null;
  }

  /** Read a passive catalog mark through this client's authenticated transport.
   * Useful when an embedding backend protects even public upstream assets. */
  async downloadCatalogAsset(
    logoAssetPath: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<Blob> {
    if (
      !/^catalog-assets\/[a-zA-Z0-9_./-]+$/.test(logoAssetPath) ||
      logoAssetPath.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new TypeError("A catalog asset path is required");
    const response = await this.requestResponse("GET", `/v1/${logoAssetPath}`, {}, options);
    const type = response.headers.get("content-type")?.split(";")[0] ?? "";
    if (!type.startsWith("image/")) {
      await response.body?.cancel();
      throw new Error("The catalog asset is not an image");
    }
    const bytes = await readBoundedResponseBytes(response, 2_000_000, null);
    return new Blob([Uint8Array.from(bytes)], { type });
  }
}
