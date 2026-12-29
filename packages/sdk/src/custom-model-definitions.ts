import type { OpenGeniClient } from "./client";
import type {
  OrganizationModelProviderKind,
  OrganizationProviderCustomModel,
  SetCustomModelDefinitionRequest,
  WorkspaceGatewayCustomModel,
} from "./types";

type CustomModelDefinitionClient = Pick<OpenGeniClient, "requestJson">;

/** Workspace custom-model providers whose models take a live definition. */
export type WorkspaceDefinableModelProviderKind =
  | "anthropic"
  | "claude_subscription"
  | "vercel_gateway"
  | "openrouter"
  | "opper";

/**
 * Set (or with null, clear) a workspace custom model's own live definition:
 * its limits, reasoning efforts, capabilities, Claude features and labels.
 */
export async function setWorkspaceCustomModelDefinition(
  client: CustomModelDefinitionClient,
  workspaceId: string,
  providerKind: WorkspaceDefinableModelProviderKind,
  customModelId: string,
  request: SetCustomModelDefinitionRequest,
): Promise<WorkspaceGatewayCustomModel> {
  return await client.requestJson<WorkspaceGatewayCustomModel>(
    "PUT",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}/definition`,
    request,
  );
}

/**
 * Set (or with null, clear) an organization custom model's own live
 * definition: its limits, reasoning efforts, capabilities, Claude features
 * and labels.
 */
export async function setOrganizationProviderCustomModelDefinition(
  client: CustomModelDefinitionClient,
  organizationId: string,
  providerKind: OrganizationModelProviderKind,
  customModelId: string,
  request: SetCustomModelDefinitionRequest,
): Promise<OrganizationProviderCustomModel> {
  return await client.requestJson<OrganizationProviderCustomModel>(
    "PUT",
    `/v1/organizations/${encodeURIComponent(organizationId)}/model-providers/${providerKind}/custom-models/${encodeURIComponent(customModelId)}/definition`,
    request,
  );
}
