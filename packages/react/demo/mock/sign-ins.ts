import type {
  AttachedBrowserDevice,
  AttachedBrowserDeviceListOptions,
  AttachedBrowserDeviceListResponse,
  AuthRun,
  AuthRunListOptions,
  AuthRunListResponse,
  AuthRunMutationResponse,
  BrowserIdentity,
  BrowserIdentityListOptions,
  BrowserIdentityListResponse,
  BrowserIdentityMutationResponse,
  BrowserRevisionListResponse,
  CreateBrowserIdentityRequest,
  CreateInteractionInterventionRequest,
  CreateNetworkRouteRequest,
  CreateSiteAuthConnectionRequest,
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
  UpdateBrowserIdentityRequest,
  UpdateNetworkRouteRequest,
  UpdateSiteAuthConnectionRequest,
  VerifyAuthRunRequest,
} from "@opengeni/sdk";
import {
  ACCOUNT_ID,
  MANAGER_SESSION_ID,
  WORKSPACE_ID,
  authRunSettled,
  demoUuid,
  fabricateBrowserIdentity,
} from "./fixtures";
import { DemoWorkspaces } from "./workspaces";

/** Network routes, site sign-ins, requests for a person's help and saved browser profiles. @internal */
export class DemoSignIns extends DemoWorkspaces {
  async listNetworkRoutes(
    _workspaceId: string,
    options: NetworkRouteListOptions = {},
  ): Promise<NetworkRouteListResponse> {
    return {
      revision: this.networkRouteRevision,
      routes: [...this.networkRoutes.values()].filter(
        (route) => options.includeArchived || route.status === "active",
      ),
    };
  }

  async getNetworkRoute(_workspaceId: string, routeId: string): Promise<NetworkRoute> {
    const route = this.networkRoutes.get(routeId);
    if (!route) throw new Error("NetworkRoute not found");
    return route;
  }

  async createNetworkRoute(
    _workspaceId: string,
    request: CreateNetworkRouteRequest,
  ): Promise<NetworkRouteMutationResponse> {
    const now = new Date().toISOString();
    const route: NetworkRoute = {
      id: demoUuid(),
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      name: request.name,
      status: "active",
      configuration: request.configuration,
      consistency: request.consistency,
      version: 1,
      createdBySubjectId: "user:demo",
      createdAt: now,
      updatedAt: now,
    };
    this.networkRoutes.set(route.id, route);
    this.networkRouteRevision += 1;
    return { route, operationId: request.operationId, replayed: false };
  }

  async updateNetworkRoute(
    _workspaceId: string,
    routeId: string,
    request: UpdateNetworkRouteRequest,
  ): Promise<NetworkRouteMutationResponse> {
    const current = await this.getNetworkRoute(WORKSPACE_ID, routeId);
    if (current.version !== request.expectedVersion) throw new Error("NetworkRoute changed");
    const route: NetworkRoute = {
      ...current,
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.status !== undefined ? { status: request.status } : {}),
      ...(request.configuration !== undefined ? { configuration: request.configuration } : {}),
      ...(request.consistency !== undefined ? { consistency: request.consistency } : {}),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.networkRoutes.set(route.id, route);
    this.networkRouteRevision += 1;
    return { route, operationId: request.operationId, replayed: false };
  }

  async listSiteAuthConnections(
    _workspaceId: string,
    options: SiteAuthConnectionListOptions = {},
  ): Promise<SiteAuthConnectionListResponse> {
    return {
      revision: this.siteAuthRevision,
      connections: [...this.siteAuthConnections.values()].filter(
        (connection) => options.includeArchived || connection.status === "active",
      ),
    };
  }

  async getSiteAuthConnection(
    _workspaceId: string,
    connectionId: string,
  ): Promise<SiteAuthConnection> {
    const connection = this.siteAuthConnections.get(connectionId);
    if (!connection) throw new Error("SiteAuthConnection not found");
    return connection;
  }

  async createSiteAuthConnection(
    _workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
  ): Promise<SiteAuthConnectionMutationResponse> {
    const now = new Date().toISOString();
    const { operationId, ...configuration } = request;
    const connection: SiteAuthConnection = {
      ...configuration,
      id: demoUuid(),
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      status: "active",
      verificationState: "unknown",
      lastVerifiedAt: null,
      lastVerifiedUrl: null,
      lastCheckedAt: null,
      nextCheckAt: configuration.healthPolicy.mode === "maintained" ? now : null,
      maintenance: null,
      repairCode: null,
      version: 1,
      createdBySubjectId: "user:demo",
      createdAt: now,
      updatedAt: now,
    };
    this.siteAuthConnections.set(connection.id, connection);
    this.siteAuthRevision += 1;
    return { connection, operationId, replayed: false };
  }

  async updateSiteAuthConnection(
    _workspaceId: string,
    connectionId: string,
    request: UpdateSiteAuthConnectionRequest,
  ): Promise<SiteAuthConnectionMutationResponse> {
    const current = await this.getSiteAuthConnection(WORKSPACE_ID, connectionId);
    if (current.version !== request.expectedVersion) throw new Error("SiteAuthConnection changed");
    const { operationId, expectedVersion: _expectedVersion, ...requestedChanges } = request;
    const changes = Object.fromEntries(
      Object.entries(requestedChanges).filter(([, value]) => value !== undefined),
    ) as Partial<SiteAuthConnection>;
    const status = changes.status ?? current.status;
    const healthPolicy = changes.healthPolicy ?? current.healthPolicy;
    const nextCheckAt =
      status === "active" && healthPolicy.mode === "maintained"
        ? current.lastCheckedAt && healthPolicy.intervalSeconds !== null
          ? new Date(
              Date.parse(current.lastCheckedAt) + healthPolicy.intervalSeconds * 1_000,
            ).toISOString()
          : new Date().toISOString()
        : null;
    const connection: SiteAuthConnection = {
      ...current,
      ...changes,
      nextCheckAt,
      maintenance: null,
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.siteAuthConnections.set(connection.id, connection);
    this.siteAuthRevision += 1;
    return { connection, operationId, replayed: false };
  }

  async listAuthRuns(
    _workspaceId: string,
    options: AuthRunListOptions = {},
  ): Promise<AuthRunListResponse> {
    return {
      runs: [...this.authRuns.values()].filter(
        (run) =>
          (!options.browserSessionId || run.browserSessionId === options.browserSessionId) &&
          (!options.siteAuthConnectionId ||
            run.siteAuthConnectionId === options.siteAuthConnectionId) &&
          (options.includeSettled || !authRunSettled(run)),
      ),
    };
  }

  async getAuthRun(_workspaceId: string, authRunId: string): Promise<AuthRun> {
    const run = this.authRuns.get(authRunId);
    if (!run) throw new Error("AuthRun not found");
    return run;
  }

  async reportBrowserAuthRun(
    _workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: ReportAuthRunRequest,
  ): Promise<AuthRunMutationResponse> {
    const current = await this.getAuthRun(WORKSPACE_ID, authRunId);
    if (
      current.browserSessionId !== browserSessionId ||
      current.version !== request.expectedVersion
    ) {
      throw new Error("AuthRun changed");
    }
    const now = new Date().toISOString();
    const run: AuthRun = {
      ...current,
      methodId: request.methodId ?? current.methodId,
      authorityId: request.authorityId ?? current.authorityId,
      state: request.state,
      choices: request.choices ?? [],
      externalAction: request.externalAction ?? null,
      failureCode: request.failureCode ?? null,
      version: current.version + 1,
      updatedAt: now,
      settledAt: request.state === "failed" || request.state === "cancelled" ? now : null,
    };
    this.authRuns.set(run.id, run);
    return { run, operationId: request.operationId, replayed: false };
  }

  async verifyBrowserAuthRun(
    _workspaceId: string,
    browserSessionId: string,
    authRunId: string,
    request: VerifyAuthRunRequest,
  ): Promise<AuthRunMutationResponse> {
    const current = await this.getAuthRun(WORKSPACE_ID, authRunId);
    if (
      current.browserSessionId !== browserSessionId ||
      current.version !== request.expectedVersion
    ) {
      throw new Error("AuthRun changed");
    }
    const target = (this.browserTargets.get(browserSessionId) ?? []).find(
      (candidate) => candidate.id === current.targetId,
    );
    const now = new Date().toISOString();
    const run: AuthRun = {
      ...current,
      state: "verified",
      verifiedUrl: target?.url ?? null,
      version: current.version + 1,
      updatedAt: now,
      settledAt: now,
    };
    this.authRuns.set(run.id, run);
    return { run, operationId: request.operationId, replayed: false };
  }

  async listInteractionInterventions(
    _workspaceId: string,
    options: InteractionInterventionListOptions = {},
  ): Promise<InteractionInterventionListResponse> {
    return {
      interventions: [...this.interventions.values()].filter(
        (intervention) =>
          (!options.resourceKind || intervention.resourceKind === options.resourceKind) &&
          (!options.resourceId || intervention.resourceId === options.resourceId) &&
          (options.includeSettled || intervention.status === "open"),
      ),
    };
  }

  async getInteractionIntervention(
    _workspaceId: string,
    interventionId: string,
  ): Promise<InteractionIntervention> {
    const intervention = this.interventions.get(interventionId);
    if (!intervention) throw new Error("InteractionIntervention not found");
    return intervention;
  }

  async createInteractionIntervention(
    _workspaceId: string,
    request: CreateInteractionInterventionRequest,
  ): Promise<InteractionInterventionMutationResponse> {
    const now = new Date().toISOString();
    const intervention: InteractionIntervention = {
      id: demoUuid(),
      accountId: ACCOUNT_ID,
      workspaceId: WORKSPACE_ID,
      resourceKind: request.resourceKind,
      resourceId: request.resourceId,
      targetId: request.targetId,
      controllerGeneration: request.expectedControllerGeneration,
      targetGeneration: request.expectedTargetGeneration,
      documentGeneration: request.expectedDocumentGeneration,
      kind: request.kind,
      reason: request.reason,
      status: "open",
      authRunId: request.authRunId ?? null,
      originatingSessionId: MANAGER_SESSION_ID,
      originatingTurnId: null,
      originatingAttemptId: null,
      originatingToolOperationId: null,
      responseActorSubjectId: null,
      version: 1,
      operationId: request.operationId,
      expiresAt: new Date(Date.now() + (request.expiresInSeconds ?? 900) * 1_000).toISOString(),
      createdAt: now,
      updatedAt: now,
      settledAt: null,
    };
    this.interventions.set(intervention.id, intervention);
    return { intervention, operationId: request.operationId, replayed: false };
  }

  async resolveInteractionIntervention(
    _workspaceId: string,
    interventionId: string,
    request: ResolveInteractionInterventionRequest,
  ): Promise<InteractionInterventionMutationResponse> {
    const current = await this.getInteractionIntervention(WORKSPACE_ID, interventionId);
    if (current.version !== request.expectedVersion) throw new Error("Intervention changed");
    const now = new Date().toISOString();
    const intervention: InteractionIntervention = {
      ...current,
      status: request.outcome,
      responseActorSubjectId: "user:demo",
      version: current.version + 1,
      updatedAt: now,
      settledAt: now,
    };
    this.interventions.set(intervention.id, intervention);
    return { intervention, operationId: request.operationId, replayed: false };
  }

  async listAttachedBrowsers(
    _workspaceId: string,
    _options: AttachedBrowserDeviceListOptions = {},
  ): Promise<AttachedBrowserDeviceListResponse> {
    return { revision: this.browserRevision, bridges: [], devices: [] };
  }

  async getAttachedBrowser(
    _workspaceId: string,
    _deviceId: string,
  ): Promise<AttachedBrowserDevice> {
    throw new Error("Attached browser not found");
  }

  async listBrowserIdentities(
    _workspaceId: string,
    options: BrowserIdentityListOptions = {},
  ): Promise<BrowserIdentityListResponse> {
    const identities = [...this.browserIdentities.values()].filter(
      (identity) => options.includeArchived || identity.status === "active",
    );
    return { revision: this.browserRevision, identities };
  }

  async getBrowserIdentity(_workspaceId: string, identityId: string): Promise<BrowserIdentity> {
    const identity = this.browserIdentities.get(identityId);
    if (!identity) throw new Error("BrowserIdentity not found");
    return identity;
  }

  async createBrowserIdentity(
    _workspaceId: string,
    request: CreateBrowserIdentityRequest,
  ): Promise<BrowserIdentityMutationResponse> {
    const identity = fabricateBrowserIdentity({
      id: demoUuid(),
      name: request.name,
    });
    this.browserIdentities.set(identity.id, identity);
    this.browserIdentityRevisions.set(identity.id, []);
    this.browserRevision += 1;
    return { identity, operationId: request.operationId, replayed: false };
  }

  async updateBrowserIdentity(
    _workspaceId: string,
    identityId: string,
    request: UpdateBrowserIdentityRequest,
  ): Promise<BrowserIdentityMutationResponse> {
    const current = await this.getBrowserIdentity(WORKSPACE_ID, identityId);
    if (current.version !== request.expectedVersion) throw new Error("BrowserIdentity changed");
    if (
      request.defaultRevisionId &&
      !(this.browserIdentityRevisions.get(identityId) ?? []).some(
        (revision) => revision.id === request.defaultRevisionId,
      )
    ) {
      throw new Error("Browser revision not found");
    }
    const defaultChanged =
      request.defaultRevisionId !== undefined &&
      request.defaultRevisionId !== current.defaultRevisionId;
    const identity: BrowserIdentity = {
      ...current,
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.status !== undefined ? { status: request.status } : {}),
      ...(request.defaultRevisionId !== undefined
        ? { defaultRevisionId: request.defaultRevisionId }
        : {}),
      headGeneration: current.headGeneration + (defaultChanged ? 1 : 0),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    this.browserIdentities.set(identity.id, identity);
    this.browserRevision += 1;
    return { identity, operationId: request.operationId, replayed: false };
  }

  async listBrowserRevisions(
    _workspaceId: string,
    identityId: string,
  ): Promise<BrowserRevisionListResponse> {
    return {
      identity: await this.getBrowserIdentity(WORKSPACE_ID, identityId),
      revisions: [...(this.browserIdentityRevisions.get(identityId) ?? [])],
    };
  }
}
