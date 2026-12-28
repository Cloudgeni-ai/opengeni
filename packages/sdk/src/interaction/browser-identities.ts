import type { OpenGeniRequestOptions } from "../client";
import type {
  BrowserIdentity,
  BrowserIdentityListResponse,
  BrowserIdentityMutationResponse,
  BrowserRevisionListResponse,
  CreateBrowserIdentityRequest,
  UpdateBrowserIdentityRequest,
} from "./browser-identity-types";
import type { BrowserIdentityListOptions, BrowserInteractionTransport } from "./transport";

export class BrowserIdentityCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: BrowserIdentityListOptions = {},
  ): Promise<BrowserIdentityListResponse> {
    return await this.transport.listBrowserIdentities(workspaceId, options);
  }

  identity(workspaceId: string, identityId: string): BrowserIdentityResource {
    return new BrowserIdentityResource(this.transport, workspaceId, identityId);
  }

  async create(
    workspaceId: string,
    request: CreateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityResource> {
    const response = await this.transport.createBrowserIdentity(workspaceId, request, options);
    return this.identity(workspaceId, response.identity.id);
  }
}

export class BrowserIdentityResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<BrowserIdentity> {
    return await this.transport.getBrowserIdentity(this.workspaceId, this.id, options);
  }

  async revisions(options: OpenGeniRequestOptions = {}): Promise<BrowserRevisionListResponse> {
    return await this.transport.listBrowserRevisions(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateBrowserIdentityRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<BrowserIdentityMutationResponse> {
    return await this.transport.updateBrowserIdentity(this.workspaceId, this.id, request, options);
  }
}
