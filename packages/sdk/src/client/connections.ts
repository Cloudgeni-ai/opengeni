import type {
  ConnectionMetadata,
  ConnectionResponse,
  CreateConnectionRequest,
  FikenInstallRequest,
  FikenOAuthStartRequest,
  FikenOAuthStartResponse,
  GoogleDriveDisconnectRequest,
  GoogleDriveLifecycleActionRequest,
  ListConnectionsResponse,
  ListPersonalGitHubRepositoriesOptions,
  ListPersonalGitHubRepositoriesResponse,
  OAuthStartRequest,
  OAuthStartResponse,
  PersonalGitHubConnectionStatusResponse,
  PersonalGitHubDisconnectRequest,
  PersonalGitHubOAuthStartRequest,
  PersonalGitHubOAuthStartResponse,
  PersonalGitHubRepositorySelectionState,
  ReplacePersonalGitHubRepositorySelectionsRequest,
  SocialConnection,
  SocialOAuthStartRequest,
  UpdateConnectionRequest,
  VerifyPersonalGitHubRepositorySelectionsRequest,
} from "../types";
import { type VaultsApi, vaultsApi } from "../vaults-api";
import type {
  GetWorkspaceCredentialProviderResponse,
  PutWorkspaceCredentialProviderRequest,
  PutWorkspaceCredentialProviderResponse,
} from "../workspace-integrations";
import { ComputersApi } from "./computers";
import type { OpenGeniRequestOptions } from "./options";

/** Connections to outside services: OAuth, credentials, vaults and personal GitHub. @internal */
export class ConnectionsApi extends ComputersApi {
  /** The workspace's HTTP credential provider, or null when none is configured. */
  async getWorkspaceCredentialProvider(
    workspaceId: string,
  ): Promise<GetWorkspaceCredentialProviderResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/credential-provider`);
  }

  /**
   * Create or update the workspace credential provider. The signing secret is
   * returned only when the provider is first created; store it then.
   */
  async putWorkspaceCredentialProvider(
    workspaceId: string,
    request: PutWorkspaceCredentialProviderRequest,
  ): Promise<PutWorkspaceCredentialProviderResponse> {
    return this.requestJson("PUT", `/v1/workspaces/${workspaceId}/credential-provider`, request);
  }

  async deleteWorkspaceCredentialProvider(workspaceId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}/credential-provider`);
  }

  /** Uses this client's fixed actor and standard contract/error/abort handling.
   * Disconnect revokes Opengeni connection access, not upstream provider consent. */

  connectTransport(): import("@opengeni/connect").ConnectTransport {
    const root = (workspaceId: string) =>
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/connect`;
    return {
      catalog: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/catalog`, undefined, undefined, options),
      accounts: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/accounts`, undefined, undefined, options),
      pending: (workspaceId, options) =>
        this.requestJson("GET", `${root(workspaceId)}/attempts`, undefined, undefined, options),
      finishUnfinished: (workspaceId, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/finish`,
          undefined,
          undefined,
          options,
        ),
      begin: (workspaceId, input, options) =>
        this.requestJson("POST", `${root(workspaceId)}/attempts`, input, undefined, options),
      get: (workspaceId, id, options) =>
        this.requestJson(
          "GET",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}`,
          undefined,
          undefined,
          options,
        ),
      advance: (workspaceId, id, input, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}/advance`,
          input,
          undefined,
          options,
        ),
      cancel: (workspaceId, id, input, options) =>
        this.requestJson(
          "POST",
          `${root(workspaceId)}/attempts/${encodeURIComponent(id)}/cancel`,
          input,
          undefined,
          options,
        ),
      disconnect: async (workspaceId, id, options) => {
        if (id.startsWith("social:")) {
          const connectionId = id.slice("social:".length);
          if (!/^[0-9a-f-]{36}$/i.test(connectionId)) throw new Error("Invalid social account ID");
          await this.disconnectSocialConnection(workspaceId, connectionId);
          return;
        }
        if (id.startsWith("github-installation:")) {
          const installationId = id.slice("github-installation:".length);
          if (
            !/^[1-9][0-9]*$/.test(installationId) ||
            !Number.isSafeInteger(Number(installationId))
          )
            throw new Error("Invalid GitHub installation ID");
          await this.requestJson(
            "DELETE",
            `/v1/workspaces/${encodeURIComponent(workspaceId)}/github/installations/${installationId}`,
            undefined,
            undefined,
            options,
          );
          return;
        }
        const expectedVersion = options?.expectedVersion;
        if (
          expectedVersion !== undefined &&
          (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
        ) {
          throw new Error("invalid expected connection version");
        }
        const query = expectedVersion === undefined ? "" : `?expectedVersion=${expectedVersion}`;
        await this.requestJson(
          "DELETE",
          `/v1/workspaces/${encodeURIComponent(workspaceId)}/connections/${encodeURIComponent(id)}${query}`,
          undefined,
          undefined,
          options,
        );
      },
    };
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async browseAtlassianSources(
    workspaceId: string,
    connectionId: string,
  ): Promise<import("@opengeni/contracts/atlassian").AtlassianBrowseResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/browse`,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async saveAtlassianSources(
    workspaceId: string,
    connectionId: string,
    request: import("@opengeni/contracts/atlassian").SaveAtlassianSourcesRequest,
  ): Promise<import("../types").ConnectionResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/source`,
      request,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async setAtlassianLifecycle(
    workspaceId: string,
    connectionId: string,
    request: import("@opengeni/contracts/atlassian").AtlassianLifecycleActionRequest,
  ): Promise<import("../types").ConnectionResponse> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/atlassian/${connectionId}/lifecycle`,
      request,
    );
  }

  /** Begin durable setup. Completion requirements are provider-specific. */
  beginConnect(
    workspaceId: string,
    request: {
      providerId: string;
      ownership: "personal" | "workspace";
      returnUrl: string;
      idempotencyKey: string;
      reconnectAccountId?: string;
      /** Additional provider access to ask for; only with `reconnectAccountId`. */
      requestedScopes?: string[];
      installationTarget?: import("@opengeni/contracts/connect").ConnectInstallationTarget;
    },
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt>;
  beginConnect(
    workspaceId: string,
    request: import("@opengeni/contracts/connect").BeginConnectRequest,
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt>;
  async beginConnect(
    workspaceId: string,
    request: {
      providerId: string;
      ownership: "personal" | "workspace";
      returnUrl: string;
      idempotencyKey: string;
      reconnectAccountId?: string;
      requestedScopes?: string[];
      installationTarget?: import("@opengeni/contracts/connect").ConnectInstallationTarget;
      mcpSetup?: import("@opengeni/contracts/connect").PreparedMcpSetup;
    },
  ): Promise<import("@opengeni/contracts/connect").ConnectAttempt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/connect/attempts`, request);
  }

  // Metadata reads never carry values; `revealField` is the one audited
  // plaintext route. `{{secret:…}}` references resolve at execution time.

  /** Vault, item, field-history, session-policy and 1Password routes for one workspace. */
  vaults(workspaceId: string): VaultsApi {
    return vaultsApi(this, workspaceId);
  }

  /** This authenticated user's accounts across the organization, plus current-workspace shared accounts.
   * Inactive accounts are opt-in for settings display; execution pickers keep the active default. */
  async listOwnConnectionAccounts(
    workspaceId: string,
    options: { includeInactive?: boolean } = {},
  ): Promise<ConnectionMetadata[]> {
    const response = await this.requestJson<ListConnectionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/accounts`,
      undefined,
      options.includeInactive === true ? { includeInactive: "true" } : {},
    );
    return response.connections;
  }

  async listConnections(workspaceId: string): Promise<ConnectionMetadata[]> {
    const response = await this.requestJson<ListConnectionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections`,
    );
    return response.connections;
  }

  /** Secret-free status for the caller's exact personal GitHub connection. */
  async personalGitHubStatus(workspaceId: string): Promise<PersonalGitHubConnectionStatusResponse> {
    return await this.requestJson<PersonalGitHubConnectionStatusResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/github`,
    );
  }

  /** Start the dedicated personal GitHub authorization-code + PKCE flow. */
  async startPersonalGitHubOAuth(
    workspaceId: string,
    request: Omit<PersonalGitHubOAuthStartRequest, "connectionId"> = {},
  ): Promise<PersonalGitHubOAuthStartResponse> {
    return await this.requestJson<PersonalGitHubOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/github/oauth/start`,
      request,
    );
  }

  /** Re-authorize one exact personal GitHub Connection generation in place. */
  async reconnectPersonalGitHub(
    workspaceId: string,
    connectionId: string,
    request: Omit<PersonalGitHubOAuthStartRequest, "connectionId"> = {},
  ): Promise<PersonalGitHubOAuthStartResponse> {
    return await this.requestJson<PersonalGitHubOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/reconnect`,
      request,
    );
  }

  /** Revoke one exact generation through an idempotent owner-only disconnect. */
  async disconnectPersonalGitHub(
    workspaceId: string,
    connectionId: string,
    request: PersonalGitHubDisconnectRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  /** Browse one bounded page of repositories visible to one exact owner connection. */
  async listPersonalGitHubRepositories(
    workspaceId: string,
    connectionId: string,
    options: ListPersonalGitHubRepositoriesOptions = {},
  ): Promise<ListPersonalGitHubRepositoriesResponse> {
    return await this.requestJson<ListPersonalGitHubRepositoriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories`,
      undefined,
      {
        ...(options.cursor !== undefined ? { cursor: String(options.cursor) } : {}),
        ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
        ...(options.query ? { query: options.query } : {}),
      },
    );
  }

  /** Atomically replace the exact owner connection's selected repository set. */
  async replacePersonalGitHubRepositorySelections(
    workspaceId: string,
    connectionId: string,
    request: ReplacePersonalGitHubRepositorySelectionsRequest,
  ): Promise<PersonalGitHubRepositorySelectionState> {
    return await this.requestJson<PersonalGitHubRepositorySelectionState>(
      "PUT",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories`,
      request,
    );
  }

  /** Revalidate every selected repository without accepting provider URLs from the caller. */
  async verifyPersonalGitHubRepositorySelections(
    workspaceId: string,
    connectionId: string,
    request: VerifyPersonalGitHubRepositorySelectionsRequest,
  ): Promise<PersonalGitHubRepositorySelectionState> {
    return await this.requestJson<PersonalGitHubRepositorySelectionState>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}/github/repositories/verify`,
      request,
    );
  }

  async createConnection(
    workspaceId: string,
    request: CreateConnectionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections`,
      request,
    );
    return response.connection;
  }

  /**
   * Verify a pasted Fiken personal API token and store it as the
   * workspace-shared Fiken connection (or rewrite an existing one in place).
   */
  async installFikenConnection(
    workspaceId: string,
    request: FikenInstallRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/fiken/install`,
      request,
    );
    return response.connection;
  }

  /** Start the Fiken OAuth flow for the workspace-shared Fiken connection. */
  async startFikenOAuth(
    workspaceId: string,
    request: FikenOAuthStartRequest = {},
  ): Promise<FikenOAuthStartResponse> {
    return await this.requestJson<FikenOAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/fiken/oauth/start`,
      request,
    );
  }

  async updateConnection(
    workspaceId: string,
    connectionId: string,
    request: UpdateConnectionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  async deleteConnection(workspaceId: string, connectionId: string): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
    );
    return response.connection;
  }

  /**
   * @deprecated The native Google Drive source connection was removed with
   * Integration Knowledge sync. Use `deleteConnection`; this method goes in
   * the next SDK major.
   */
  async disconnectGoogleDriveConnection(
    workspaceId: string,
    connectionId: string,
    request: GoogleDriveDisconnectRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/connections/${connectionId}`,
      request,
    );
    return response.connection;
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async transitionGoogleDriveLifecycle(
    workspaceId: string,
    connectionId: string,
    request: GoogleDriveLifecycleActionRequest,
  ): Promise<ConnectionMetadata> {
    const response = await this.requestJson<ConnectionResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/connections/google-drive/${connectionId}/lifecycle`,
      request,
    );
    return response.connection;
  }

  /** Start an OAuth connection flow; redirect the user to the returned `authorizationUrl`. */
  async startConnectionOAuth(
    workspaceId: string,
    request: OAuthStartRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/connections/oauth/start`,
      request,
      {},
      options,
    );
  }

  /**
   * Start a first-party social OAuth flow (X / Reddit); redirect the user to
   * the returned `authorizationUrl`. The completed connection lands in
   * `listSocialConnections`.
   */
  async startSocialOAuth(
    workspaceId: string,
    request: SocialOAuthStartRequest,
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/social/oauth/start`,
      request,
    );
  }

  /** Connected social accounts (X / Reddit / pushed custom providers). */
  async listSocialConnections(workspaceId: string): Promise<SocialConnection[]> {
    return await this.requestJson<SocialConnection[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/social/connections`,
    );
  }

  /** Drop the stored social OAuth credential and disable the connection. */
  async disconnectSocialConnection(
    workspaceId: string,
    connectionId: string,
  ): Promise<SocialConnection> {
    return await this.requestJson<SocialConnection>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/social/connections/${connectionId}`,
    );
  }
}
