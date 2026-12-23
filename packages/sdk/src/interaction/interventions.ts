import type { OpenGeniRequestOptions } from "../client";
import type {
  CreateInteractionInterventionRequest,
  InteractionIntervention,
  InteractionInterventionListResponse,
  InteractionInterventionMutationResponse,
  ResolveInteractionInterventionRequest,
} from "./intervention-types";
import type { BrowserInteractionTransport, InteractionInterventionListOptions } from "./transport";

export class InteractionInterventionCollection {
  constructor(private readonly transport: BrowserInteractionTransport) {}

  async list(
    workspaceId: string,
    options: InteractionInterventionListOptions = {},
  ): Promise<InteractionInterventionListResponse> {
    return await this.transport.listInteractionInterventions(workspaceId, options);
  }

  intervention(workspaceId: string, interventionId: string): InteractionInterventionResource {
    return new InteractionInterventionResource(this.transport, workspaceId, interventionId);
  }

  async create(
    workspaceId: string,
    request: CreateInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionResource> {
    const response = await this.transport.createInteractionIntervention(
      workspaceId,
      request,
      options,
    );
    return this.intervention(workspaceId, response.intervention.id);
  }
}

export class InteractionInterventionResource {
  constructor(
    private readonly transport: BrowserInteractionTransport,
    readonly workspaceId: string,
    readonly id: string,
  ) {}

  async get(options: OpenGeniRequestOptions = {}): Promise<InteractionIntervention> {
    return await this.transport.getInteractionIntervention(this.workspaceId, this.id, options);
  }

  async resolve(
    request: ResolveInteractionInterventionRequest,
    options: OpenGeniRequestOptions = {},
  ): Promise<InteractionInterventionMutationResponse> {
    return await this.transport.resolveInteractionIntervention(
      this.workspaceId,
      this.id,
      request,
      options,
    );
  }
}
