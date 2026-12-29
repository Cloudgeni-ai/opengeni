import type {
  CreateWorkspaceWebhookRequest,
  CreateWorkspaceWebhookResponse,
  ListWorkspaceWebhookDeliveriesResponse,
  ListWorkspaceWebhooksResponse,
  UpdateWorkspaceWebhookRequest,
  WorkspaceWebhook,
  WorkspaceWebhookDelivery,
} from "../workspace-integrations";
import { SubscriptionAccountsApi } from "./subscription-accounts";

/** Workspace webhooks and their deliveries. @internal */
export class WebhooksApi extends SubscriptionAccountsApi {
  async listWorkspaceWebhooks(workspaceId: string): Promise<ListWorkspaceWebhooksResponse> {
    return this.requestJson("GET", `/v1/workspaces/${workspaceId}/webhooks`);
  }

  /** Create a webhook. The signing secret is returned only in this response. */
  async createWorkspaceWebhook(
    workspaceId: string,
    request: CreateWorkspaceWebhookRequest,
  ): Promise<CreateWorkspaceWebhookResponse> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/webhooks`, request);
  }

  async updateWorkspaceWebhook(
    workspaceId: string,
    webhookId: string,
    request: UpdateWorkspaceWebhookRequest,
  ): Promise<WorkspaceWebhook> {
    return this.requestJson(
      "PATCH",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}`,
      request,
    );
  }

  async deleteWorkspaceWebhook(workspaceId: string, webhookId: string): Promise<void> {
    await this.requestVoid("DELETE", `/v1/workspaces/${workspaceId}/webhooks/${webhookId}`);
  }

  async listWorkspaceWebhookDeliveries(
    workspaceId: string,
    webhookId: string,
    options: { limit?: number } = {},
  ): Promise<ListWorkspaceWebhookDeliveriesResponse> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}/deliveries`,
      undefined,
      options.limit !== undefined ? { limit: String(options.limit) } : {},
    );
  }

  /** Queue a delivered or failed delivery again with a fresh attempt budget. */
  async redeliverWorkspaceWebhookDelivery(
    workspaceId: string,
    webhookId: string,
    deliveryId: string,
  ): Promise<WorkspaceWebhookDelivery> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/webhooks/${webhookId}/deliveries/${deliveryId}/redeliver`,
    );
  }
}
