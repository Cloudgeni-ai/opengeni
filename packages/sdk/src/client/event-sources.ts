import type {
  CreateEventSourceRequest,
  CreateEventSourceResponse,
  EventDelivery,
  EventSource,
  EventTypeDescriptor,
  ListEventDeliveriesResponse,
  ListInboundEventsResponse,
  ReadyEventSource,
  RotateEventSourceSecretResponse,
  SendTestEventRequest,
  SendTestEventResponse,
  UpdateEventSourceRequest,
} from "@opengeni/contracts";
import { ConsoleApi } from "./console";
import { eventPageQuery } from "./requests";

/** Event sources, their deliveries and inbound events. @internal */
export class EventSourcesApi extends ConsoleApi {
  // A webhook source gets its own URL; its signing secret is returned once, on
  // create and on rotate. Automations name sources in their `events` triggers.

  async listEventSources(workspaceId: string): Promise<EventSource[]> {
    const response = await this.requestJson<{ sources: EventSource[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources`,
    );
    return response.sources;
  }

  /**
   * Sources the caller can use without setting them up, listed by key until
   * used: MCP servers they are signed in to that offer events, their Gmail
   * accounts and This workspace. Create one with `createEventSource` and the
   * request `readyEventSourceRequest(key)` gives; adding it again returns the
   * same source. A trigger may also name one by its key.
   */
  async listReadyEventSources(workspaceId: string): Promise<ReadyEventSource[]> {
    const response = await this.requestJson<{ sources: ReadyEventSource[] }>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/ready`,
    );
    return response.sources;
  }

  async createEventSource(
    workspaceId: string,
    request: CreateEventSourceRequest,
  ): Promise<CreateEventSourceResponse> {
    return await this.requestJson<CreateEventSourceResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources`,
      request,
    );
  }

  async getEventSource(workspaceId: string, sourceId: string): Promise<EventSource> {
    return await this.requestJson<EventSource>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
    );
  }

  async updateEventSource(
    workspaceId: string,
    sourceId: string,
    request: UpdateEventSourceRequest,
  ): Promise<EventSource> {
    return await this.requestJson<EventSource>(
      "PATCH",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
      request,
    );
  }

  /** Refused with 409 while an automation still listens to the source. */
  async deleteEventSource(workspaceId: string, sourceId: string): Promise<void> {
    await this.requestJson<unknown>(
      "DELETE",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}`,
    );
  }

  /** A new signing secret for a Standard Webhooks source, shown once. */
  async rotateEventSourceSecret(
    workspaceId: string,
    sourceId: string,
  ): Promise<RotateEventSourceSecretResponse> {
    return await this.requestJson<RotateEventSourceSecretResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/rotate-secret`,
    );
  }

  /** Send a test event through the source, as if its app had sent it. */
  async sendTestEvent(
    workspaceId: string,
    sourceId: string,
    request: SendTestEventRequest = {},
  ): Promise<SendTestEventResponse> {
    return await this.requestJson<SendTestEventResponse>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/test`,
      request,
    );
  }

  /** The source's delivery log, newest first. */
  async listEventDeliveries(
    workspaceId: string,
    sourceId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ListEventDeliveriesResponse> {
    return await this.requestJson<ListEventDeliveriesResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/deliveries`,
      undefined,
      eventPageQuery(options),
    );
  }

  /** Process a stored delivery again; its events fire triggers again. */
  async replayEventDelivery(
    workspaceId: string,
    sourceId: string,
    deliveryId: string,
  ): Promise<EventDelivery> {
    const response = await this.requestJson<{ delivery: EventDelivery }>(
      "POST",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/deliveries/${deliveryId}/replay`,
    );
    return response.delivery;
  }

  /** The source's normalized events, newest first. */
  async listInboundEvents(
    workspaceId: string,
    sourceId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<ListInboundEventsResponse> {
    return await this.requestJson<ListInboundEventsResponse>(
      "GET",
      `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/events`,
      undefined,
      eventPageQuery(options),
    );
  }

  /** Event types a trigger can listen to on this source, known and recently seen. */
  async listEventSourceTypes(
    workspaceId: string,
    sourceId: string,
  ): Promise<EventTypeDescriptor[]> {
    const response = await this.requestJson<{
      eventTypes: EventTypeDescriptor[];
    }>("GET", `/v1/workspaces/${workspaceId}/event-sources/${sourceId}/event-types`);
    return response.eventTypes;
  }
}
