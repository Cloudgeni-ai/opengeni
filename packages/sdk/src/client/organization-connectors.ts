import type {
  AutoConnectSupport,
  ChangeConnectorAddressRequest,
  ChangeOrganizationConnectorAddressResponse,
  CheckMcpTrustedIssuerRequest,
  CheckMcpTrustedIssuerResponse,
  CheckOrganizationConnectorAutoConnectRequest,
  CreateMcpTrustedIssuerRequest,
  CreateOrganizationConnectorRequest,
  ListMcpTrustedIssuerEventsResponse,
  ListMcpTrustedIssuersResponse,
  ListOrganizationConnectorsResponse,
  McpTrustedIssuer,
  OrganizationConnector,
  PreviewOrganizationApiIntegrationRequest,
  TestOrganizationConnectorAutoConnectResponse,
  UpdateMcpTrustedIssuerRequest,
  UpdateOrganizationConnectorRequest,
} from "@opengeni/contracts";
import type {
  ApiIntegrationPreview,
  OrganizationMcpConnection,
  OrganizationMcpConnectionList,
  UpdateOrganizationMcpConnectionRequest,
} from "../types";
import { NativeAppsApi } from "./native-apps";

/** Organization connectors, trusted token issuers and organization MCP connections. @internal */
export class OrganizationConnectorsApi extends NativeAppsApi {
  /** The organization's connectors and where each works (organization owners and admins). */
  async listOrganizationConnectors(organizationId: string): Promise<OrganizationConnector[]> {
    const response = await this.requestJson<ListOrganizationConnectorsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/connectors`,
    );
    return response.connectors;
  }

  /**
   * Preview an API integration (a reviewed definition, or a custom OpenAPI or
   * GraphQL API) for the organization before adding it: its tools, how it
   * signs in, and the revision `createOrganizationConnector` must match.
   */
  async previewOrganizationApiIntegration(
    organizationId: string,
    request: PreviewOrganizationApiIntegrationRequest,
  ): Promise<ApiIntegrationPreview> {
    return await this.requestJson<ApiIntegrationPreview>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/api-integrations/preview`,
      request,
    );
  }

  /**
   * Add a catalog connector, a custom MCP server or a previewed API
   * integration for the workspaces its availability selects.
   */
  async createOrganizationConnector(
    organizationId: string,
    request: CreateOrganizationConnectorRequest,
  ): Promise<OrganizationConnector> {
    return await this.requestJson<OrganizationConnector>(
      "POST",
      `/v1/organizations/${organizationId}/connectors`,
      request,
    );
  }

  /** Change where it works, its tools, whether it is on, or its organization key. */
  async updateOrganizationConnector(
    organizationId: string,
    connectorId: string,
    request: UpdateOrganizationConnectorRequest,
  ): Promise<OrganizationConnector> {
    return await this.requestJson<OrganizationConnector>(
      "PATCH",
      `/v1/organizations/${organizationId}/connectors/${connectorId}`,
      request,
    );
  }

  /**
   * Move a custom MCP server to another address in place: the same connector
   * and tool names in every workspace it reaches. The organization key goes to
   * a new host only with `keepSavedSignIn`; each person signs in once more.
   */
  async changeOrganizationConnectorAddress(
    organizationId: string,
    connectorId: string,
    request: ChangeConnectorAddressRequest,
  ): Promise<ChangeOrganizationConnectorAddressResponse> {
    return await this.requestJson<ChangeOrganizationConnectorAddressResponse>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/${connectorId}/address`,
      request,
    );
  }

  /** Remove it; every workspace stops serving it at once. */
  async deleteOrganizationConnector(organizationId: string, connectorId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/connectors/${connectorId}`,
    );
  }

  /**
   * Whether a connector can connect everyone automatically: its server must
   * accept ID-JAGs (MCP Enterprise-Managed Authorization). Ask before adding it.
   */
  async checkOrganizationConnectorAutoConnect(
    organizationId: string,
    request: CheckOrganizationConnectorAutoConnectRequest,
  ): Promise<AutoConnectSupport> {
    return await this.requestJson<AutoConnectSupport>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/auto-connect/check`,
      request,
    );
  }

  /**
   * Try an auto-connect connector as yourself: Opengeni signs an ID-JAG for
   * you and the app redeems it. Saves only the outcome on the connector.
   */
  async testOrganizationConnectorAutoConnect(
    organizationId: string,
    connectorId: string,
  ): Promise<TestOrganizationConnectorAutoConnectResponse> {
    return await this.requestJson<TestOrganizationConnectorAutoConnectResponse>(
      "POST",
      `/v1/organizations/${organizationId}/connectors/${connectorId}/auto-connect/test`,
      {},
    );
  }

  /**
   * Connect yourself to an auto-connect connector that works in this
   * workspace. When the app refuses, the message says why; sign in instead.
   */
  async connectWorkspaceOrganizationConnector(
    workspaceId: string,
    connectorId: string,
  ): Promise<{ status: "connected" } | { status: "refused"; message: string }> {
    return await this.requestJson<{ status: "connected" } | { status: "refused"; message: string }>(
      "POST",
      `/v1/workspaces/${workspaceId}/organization-connectors/${connectorId}/connect`,
      {},
    );
  }

  /**
   * Issuers whose ID-JAGs connect members to the organization MCP server
   * with no sign-in (Claude's organization issuer, or an identity provider),
   * with the MCP URL and audience to give the app. Owners and admins.
   */
  async listMcpTrustedIssuers(organizationId: string): Promise<ListMcpTrustedIssuersResponse> {
    return await this.requestJson<ListMcpTrustedIssuersResponse>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers`,
    );
  }

  /** Look an issuer up before trusting it: whether its signing keys load. */
  async checkMcpTrustedIssuer(
    organizationId: string,
    request: CheckMcpTrustedIssuerRequest,
  ): Promise<CheckMcpTrustedIssuerResponse> {
    return await this.requestJson<CheckMcpTrustedIssuerResponse>(
      "POST",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/check`,
      request,
    );
  }

  /** Trust an issuer, with the access every app it connects gets. */
  async createMcpTrustedIssuer(
    organizationId: string,
    request: CreateMcpTrustedIssuerRequest,
  ): Promise<McpTrustedIssuer> {
    return await this.requestJson<McpTrustedIssuer>(
      "POST",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers`,
      request,
    );
  }

  /**
   * Change a trusted issuer. New access applies to every app it connected;
   * turning it off disconnects them.
   */
  async updateMcpTrustedIssuer(
    organizationId: string,
    trustedIssuerId: string,
    request: UpdateMcpTrustedIssuerRequest,
  ): Promise<McpTrustedIssuer> {
    return await this.requestJson<McpTrustedIssuer>(
      "PATCH",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}`,
      request,
    );
  }

  /** Stop trusting an issuer and disconnect every app it connected. */
  async deleteMcpTrustedIssuer(organizationId: string, trustedIssuerId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}`,
    );
  }

  /** Recent auto-connect attempts through an issuer, refusals with their reason. */
  async listMcpTrustedIssuerEvents(
    organizationId: string,
    trustedIssuerId: string,
  ): Promise<ListMcpTrustedIssuerEventsResponse> {
    return await this.requestJson<ListMcpTrustedIssuerEventsResponse>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-trusted-issuers/${trustedIssuerId}/events`,
    );
  }

  /**
   * Agents people connected to the organization MCP server (`/v1/mcp`).
   * Everyone sees their own; owners and admins see everyone's. Browser only:
   * keys and agents are refused, so an agent can't widen its own access.
   */
  async listOrganizationMcpConnections(
    organizationId: string,
  ): Promise<OrganizationMcpConnectionList> {
    return await this.requestJson<OrganizationMcpConnectionList>(
      "GET",
      `/v1/organizations/${organizationId}/mcp-connections`,
    );
  }

  /** Change what a connected agent can do and where; its next request uses it. Only its person. */
  async updateOrganizationMcpConnection(
    organizationId: string,
    connectionId: string,
    request: UpdateOrganizationMcpConnectionRequest,
  ): Promise<OrganizationMcpConnection> {
    return await this.requestJson<OrganizationMcpConnection>(
      "PATCH",
      `/v1/organizations/${organizationId}/mcp-connections/${connectionId}`,
      request,
    );
  }

  /** Disconnect an agent: every token it holds is refused from now on. */
  async deleteOrganizationMcpConnection(
    organizationId: string,
    connectionId: string,
  ): Promise<void> {
    // JSON even without fields: the route admits browsers only as same-origin JSON.
    await this.requestVoid(
      "DELETE",
      `/v1/organizations/${organizationId}/mcp-connections/${connectionId}`,
      {},
    );
  }
}
