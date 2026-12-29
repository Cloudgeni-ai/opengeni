import type {
  OrganizationApiIntegrationHere,
  SetOrganizationApiIntegrationHereRequest,
} from "@opengeni/contracts";
import type {
  ApiIntegrationOAuthStartRequest,
  ApiIntegrationPreview,
  ApiIntegrationUninstallPreview,
  GoogleDriveBrowseResponse,
  InstallApiIntegrationRequest,
  InstalledApiIntegration,
  IntegrationFacetMutationResult,
  IntegrationFacetRemovalResult,
  IntegrationInstanceFacetsResponse,
  ListApiIntegrationsResponse,
  ListIntegrationDefinitionsResponse,
  MutateIntegrationFacetRequest,
  OAuthStartResponse,
  PreviewApiIntegrationRequest,
  SaveGoogleDriveIntegrationSourceRequest,
  UninstallApiIntegrationRequest,
  UninstallApiIntegrationResult,
  UpsertIntegrationFacetRequest,
} from "../types";
import { InstructionsApi } from "./instructions";

/** API integrations and their facets. @internal */
export class IntegrationsApi extends InstructionsApi {
  /** List installed protocol-neutral OpenAPI and GraphQL Integrations. */
  async listApiIntegrations(workspaceId: string): Promise<ListApiIntegrationsResponse> {
    return await this.requestJson<ListApiIntegrationsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations`,
    );
  }

  /** List curated provider definitions without exposing deployment OAuth credentials. */
  async listIntegrationDefinitions(
    workspaceId: string,
  ): Promise<ListIntegrationDefinitionsResponse> {
    return await this.requestJson<ListIntegrationDefinitionsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/definitions`,
    );
  }

  /** Detect and compile an Integration without mutating workspace state. */
  async previewApiIntegration(
    workspaceId: string,
    request: PreviewApiIntegrationRequest,
  ): Promise<ApiIntegrationPreview> {
    return await this.requestJson<ApiIntegrationPreview>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/preview`,
      request,
    );
  }

  /** Start a signed PKCE OAuth flow for a built-in Google or Microsoft definition. */
  async startApiIntegrationOAuth(
    workspaceId: string,
    request: ApiIntegrationOAuthStartRequest,
  ): Promise<OAuthStartResponse> {
    return await this.requestJson<OAuthStartResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/oauth/start`,
      request,
    );
  }

  /** Install only the exact immutable revision and digest accepted in preview. */
  async installApiIntegration(
    workspaceId: string,
    request: InstallApiIntegrationRequest,
  ): Promise<InstalledApiIntegration> {
    return await this.requestJson<InstalledApiIntegration>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/install`,
      request,
    );
  }

  async previewApiIntegrationUninstall(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
  ): Promise<ApiIntegrationUninstallPreview> {
    return await this.requestJson<ApiIntegrationUninstallPreview>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/uninstall-preview`,
    );
  }

  /**
   * Turn the organization's API integration off in this workspace, or back
   * on. It stays managed in the organization's settings.
   */
  async setOrganizationApiIntegrationHere(
    workspaceId: string,
    capabilityId: string,
    request: SetOrganizationApiIntegrationHereRequest,
  ): Promise<OrganizationApiIntegrationHere> {
    return await this.requestJson<OrganizationApiIntegrationHere>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/organization`,
      request,
    );
  }

  /** Remove one Integration instance without deleting its Connection or sibling instances. */
  async uninstallApiIntegration(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    request: UninstallApiIntegrationRequest,
  ): Promise<UninstallApiIntegrationResult> {
    return await this.requestJson<UninstallApiIntegrationResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}`,
      request,
    );
  }

  /** List immutable provider facets and their exact per-account bindings. */
  async listIntegrationFacets(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
  ): Promise<IntegrationInstanceFacetsResponse> {
    return await this.requestJson<IntegrationInstanceFacetsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets`,
    );
  }

  /** Configure or OCC-update one adapter-owned facet on an Integration instance. */
  async configureIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: UpsertIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}`,
      request,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async browseGoogleDriveFacetSource(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    options: {
      parentId?: string | undefined;
      pageToken?: string | undefined;
    } = {},
  ): Promise<GoogleDriveBrowseResponse> {
    const query = new URLSearchParams();
    if (options.parentId) query.set("parentId", options.parentId);
    if (options.pageToken) query.set("pageToken", options.pageToken);
    const suffix = query.size > 0 ? `?${query}` : "";
    return await this.requestJson<GoogleDriveBrowseResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/browse${suffix}`,
    );
  }

  /** @deprecated Integration Knowledge sync was removed; the server answers 410. This method goes in the next SDK major. */
  async saveGoogleDriveFacetSource(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: SaveGoogleDriveIntegrationSourceRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "PUT",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/source`,
      request,
    );
  }

  async pauseIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.mutateIntegrationFacetLifecycle(
      workspaceId,
      capabilityId,
      instanceKey,
      facetKey,
      "pause",
      request,
    );
  }

  async resumeIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.mutateIntegrationFacetLifecycle(
      workspaceId,
      capabilityId,
      instanceKey,
      facetKey,
      "resume",
      request,
    );
  }

  async removeIntegrationFacet(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetRemovalResult> {
    return await this.requestJson<IntegrationFacetRemovalResult>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}`,
      request,
    );
  }

  private async mutateIntegrationFacetLifecycle(
    workspaceId: string,
    capabilityId: string,
    instanceKey: string,
    facetKey: string,
    action: "pause" | "resume",
    request: MutateIntegrationFacetRequest,
  ): Promise<IntegrationFacetMutationResult> {
    return await this.requestJson<IntegrationFacetMutationResult>(
      "POST",
      `/v1/workspaces/${workspaceId}/integrations/${encodeURIComponent(capabilityId)}/instances/${encodeURIComponent(instanceKey)}/facets/${encodeURIComponent(facetKey)}/${action}`,
      request,
    );
  }
}
