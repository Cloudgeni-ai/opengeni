import type { OpenGeniRequestOptions } from "../client";
import type {
  AuthRun,
  AuthRunListResponse,
  AuthRunMutationResponse,
  CreateSiteAuthConnectionRequest,
  ExternalAuthInteractiveRequest,
  ExternalAuthInteractiveResponse,
  ExternalAuthRunRequest,
  ExternalAuthRunResponse,
  ReportAuthRunRequest,
  SiteAuthConnection,
  SiteAuthConnectionListResponse,
  SiteAuthConnectionMutationResponse,
  StartAuthRunRequest,
  UpdateSiteAuthConnectionRequest,
  VerifyAuthRunRequest,
} from "./sign-in-types";
import type {
  AuthRunListOptions,
  BrowserInteractionTransport,
  SiteAuthConnectionListOptions,
} from "./transport";

export class SiteAuthConnectionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: SiteAuthConnectionListOptions = {},
  ): Promise<SiteAuthConnectionListResponse> {
    return await this.transport.listSiteAuthConnections(workspaceId, options);
  }

  connection(workspaceId: string, connectionId: string): SiteAuthConnectionResource {
    return new SiteAuthConnectionResource(this.transport, workspaceId, connectionId);
  }

  async create(
    workspaceId: string,
    request: CreateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionResource> {
    const response = await this.transport.createSiteAuthConnection(workspaceId, request, options);
    return this.connection(workspaceId, response.connection.id);
  }
}

export class SiteAuthConnectionResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<SiteAuthConnection> {
    return await this.transport.getSiteAuthConnection(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateSiteAuthConnectionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<SiteAuthConnectionMutationResponse> {
    return await this.transport.updateSiteAuthConnection(
      this.workspaceId,
      this.id,
      request,
      options,
    );
  }
}

export class AuthRunCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(workspaceId: string, options: AuthRunListOptions = {}): Promise<AuthRunListResponse> {
    return await this.transport.listAuthRuns(workspaceId, options);
  }

  async get(
    workspaceId: string,
    authRunId: string,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRun> {
    return await this.transport.getAuthRun(workspaceId, authRunId, options);
  }

  run(workspaceId: string, browserSessionId: string, authRunId: string): AuthRunResource {
    return new AuthRunResource(this.transport, workspaceId, browserSessionId, authRunId);
  }
}

export class BrowserAuthRunCollection {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
  ) {}

  async list(
    options: Omit<AuthRunListOptions, "browserSessionId"> = {},
  ): Promise<AuthRunListResponse> {
    return await this.transport.listAuthRuns(this.workspaceId, {
      ...options,
      browserSessionId: this.browserSessionId,
    });
  }

  run(authRunId: string): AuthRunResource {
    return new AuthRunResource(this.transport, this.workspaceId, this.browserSessionId, authRunId);
  }

  async start(
    request: StartAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunResource> {
    const response = await this.transport.startBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      request,
      options,
    );
    return this.run(response.run.id);
  }
}

export class AuthRunResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly browserSessionId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<AuthRun> {
    const run = await this.transport.getAuthRun(this.workspaceId, this.id, options);
    if (run.browserSessionId !== this.browserSessionId) {
      throw new Error("AuthRun belongs to another BrowserSession");
    }
    return run;
  }

  async report(
    request: ReportAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.transport.reportBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  async advanceExternal(
    request: ExternalAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthRunResponse> {
    return await this.transport.advanceExternalBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  /** Human-session helper. Hosted provider URLs never appear in model tools. */
  async openExternalFlow(
    request: ExternalAuthInteractiveRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<ExternalAuthInteractiveResponse> {
    return await this.transport.openExternalBrowserAuthFlow(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }

  async verify(
    request: VerifyAuthRunRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<AuthRunMutationResponse> {
    return await this.transport.verifyBrowserAuthRun(
      this.workspaceId,
      this.browserSessionId,
      this.id,
      request,
      options,
    );
  }
}
