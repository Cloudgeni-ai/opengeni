import type {
  AuthRun,
  AuthRunListOptions,
  AuthRunListResponse,
  AuthRunMutationResponse,
  CreateInteractionInterventionRequest,
  CreateNetworkRouteRequest,
  CreateSiteAuthConnectionRequest,
  ExternalAuthInteractiveRequest,
  ExternalAuthInteractiveResponse,
  ExternalAuthRunRequest,
  ExternalAuthRunResponse,
  InteractionIntervention,
  InteractionInterventionListOptions,
  InteractionInterventionListResponse,
  InteractionInterventionMutationResponse,
  NetworkRoute,
  NetworkRouteListOptions,
  NetworkRouteListResponse,
  NetworkRouteMutationResponse,
  ReportAuthRunRequest,
  ResolveInteractionInterventionRequest,
  SiteAuthConnection,
  SiteAuthConnectionListOptions,
  SiteAuthConnectionListResponse,
  SiteAuthConnectionMutationResponse,
  StartAuthRunRequest,
  UpdateNetworkRouteRequest,
  UpdateSiteAuthConnectionRequest,
  VerifyAuthRunRequest,
} from "../interaction";
import { BillingApi } from "./billing";
import type { OpenGeniRequestOptions } from "./options";

/** Network routes, site sign-ins, sign-in runs and requests for a person to step in. @internal */
export class BrowserAccessApi extends BillingApi {
  async listNetworkRoutes(
    workspaceId: string,
    options: NetworkRouteListOptions = {},
  ): Promise<NetworkRouteListResponse> {
    return await this.requestJson<NetworkRouteListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/network-routes`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRoute> {
    return await this.requestJson<NetworkRoute>(
      "GET",
      `/v1/workspaces/${workspaceId}/network-routes/${encodeURIComponent(networkRouteId)}`,
      undefined,
      {},
      options,
    );
  }

  async createNetworkRoute(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.requestJson<NetworkRouteMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/network-routes`,
      request,
      {},
      options,
    );
  }

  async updateNetworkRoute(
    workspaceId: string,
    networkRouteId: string,
    request: UpdateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.requestJson<NetworkRouteMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/network-routes/${encodeURIComponent(networkRouteId)}`,
      request,
      {},
      options,
    );
  }

  async listSiteAuthConnections(
    workspaceId: string,
    options: SiteAuthConnectionListOptions = {},
  ): Promise<SiteAuthConnectionListResponse> {
    return await this.requestJson<SiteAuthConnectionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/site-auth-connections`,
      undefined,
      options.includeArchived ? { includeArchived: "true" } : {},
      options,
    );
  }

  async getSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnection> {
    return await this.requestJson<SiteAuthConnection>(
      "GET",
      `/v1/workspaces/${workspaceId}/site-auth-connections/${encodeURIComponent(siteAuthConnectionId)}`,
      undefined,
      {},
      options,
    );
  }

  async createSiteAuthConnection(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.requestJson<SiteAuthConnectionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/site-auth-connections`,
      request,
      {},
      options,
    );
  }

  async updateSiteAuthConnection(
    workspaceId: string,
    siteAuthConnectionId: string,
    request: UpdateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.requestJson<SiteAuthConnectionMutationResponse>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/site-auth-connections/${encodeURIComponent(siteAuthConnectionId)}`,
      request,
      {},
      options,
    );
  }

  async listAuthRuns(
    workspaceId: string,
    options: AuthRunListOptions = {},
  ): Promise<AuthRunListResponse> {
    return await this.requestJson<AuthRunListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/auth-runs`,
      undefined,
      {
        ...(options.browserSessionId ? { browserSessionId: options.browserSessionId } : {}),
        ...(options.siteAuthConnectionId
          ? { siteAuthConnectionId: options.siteAuthConnectionId }
          : {}),
        ...(options.includeSettled ? { includeSettled: "true" } : {}),
      },
      options,
    );
  }

  async getAuthRun(
    workspaceId: string,
    authRunId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRun> {
    return await this.requestJson<AuthRun>(
      "GET",
      `/v1/workspaces/${workspaceId}/auth-runs/${encodeURIComponent(authRunId)}`,
      undefined,
      {},
      options,
    );
  }

  async startBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    request: StartAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs`,
      request,
      {},
      options,
    );
  }

  async reportBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ReportAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/report`,
      request,
      {},
      options,
    );
  }

  async advanceExternalBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthRunResponse> {
    return await this.requestJson<ExternalAuthRunResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/external-auth`,
      request,
      {},
      options,
    );
  }

  async openExternalBrowserAuthFlow(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ExternalAuthInteractiveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthInteractiveResponse> {
    return await this.requestJson<ExternalAuthInteractiveResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/external-auth/interactive`,
      request,
      {},
      options,
    );
  }

  async verifyBrowserAuthRun(
    workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: VerifyAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.requestJson<AuthRunMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/browser-sessions/${encodeURIComponent(browserSessionId)}/auth-runs/${encodeURIComponent(authRunId)}/verify`,
      request,
      {},
      options,
    );
  }

  async listInteractionInterventions(
    workspaceId: string,
    options: InteractionInterventionListOptions = {},
  ): Promise<InteractionInterventionListResponse> {
    return await this.requestJson<InteractionInterventionListResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/interaction-interventions`,
      undefined,
      {
        ...(options.resourceKind ? { resourceKind: options.resourceKind } : {}),
        ...(options.resourceId ? { resourceId: options.resourceId } : {}),
        ...(options.includeSettled ? { includeSettled: "true" } : {}),
      },
      options,
    );
  }

  async getInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionIntervention> {
    return await this.requestJson<InteractionIntervention>(
      "GET",
      `/v1/workspaces/${workspaceId}/interaction-interventions/${encodeURIComponent(interventionId)}`,
      undefined,
      {},
      options,
    );
  }

  async createInteractionIntervention(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.requestJson<InteractionInterventionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/interaction-interventions`,
      request,
      {},
      options,
    );
  }

  async resolveInteractionIntervention(
    workspaceId: string,
    interventionId: string,
    request: ResolveInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.requestJson<InteractionInterventionMutationResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/interaction-interventions/${encodeURIComponent(interventionId)}/resolve`,
      request,
      {},
      options,
    );
  }
}
