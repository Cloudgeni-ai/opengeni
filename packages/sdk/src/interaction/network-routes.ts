import type { OpenGeniRequestOptions } from "../client";
import type {
  CreateNetworkRouteRequest,
  NetworkRoute,
  NetworkRouteListResponse,
  NetworkRouteMutationResponse,
  UpdateNetworkRouteRequest,
} from "./network-route-types";
import type { BrowserInteractionTransport, NetworkRouteListOptions } from "./transport";

export class NetworkRouteCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: NetworkRouteListOptions = {},
  ): Promise<NetworkRouteListResponse> {
    return await this.transport.listNetworkRoutes(workspaceId, options);
  }

  route(workspaceId: string, networkRouteId: string): NetworkRouteResource {
    return new NetworkRouteResource(this.transport, workspaceId, networkRouteId);
  }

  async create(
    workspaceId: string,
    request: CreateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteResource> {
    const response = await this.transport.createNetworkRoute(workspaceId, request, options);
    return this.route(workspaceId, response.route.id);
  }
}

export class NetworkRouteResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<NetworkRoute> {
    return await this.transport.getNetworkRoute(this.workspaceId, this.id, options);
  }

  async update(
    request: UpdateNetworkRouteRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<NetworkRouteMutationResponse> {
    return await this.transport.updateNetworkRoute(this.workspaceId, this.id, request, options);
  }
}
