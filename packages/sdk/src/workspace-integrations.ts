import {
  OPENGENI_DELIVERY_ID_HEADER,
  OPENGENI_EVENT_ID_HEADER,
  OPENGENI_SIGNATURE_HEADER,
  OPENGENI_WEBHOOK_TEST_EVENT_TYPE,
  verifyOpenGeniSignature,
} from "@opengeni/contracts/workspace-integration-wire";
import type { CredentialProviderRequest, WorkspaceWebhookEvent } from "@opengeni/contracts";
import type { OpenGeniClient } from "./client";
import type {
  CreateOrganizationWebhookRequest,
  CreateOrganizationWebhookResponse,
  CreateWorkspaceCloudIdentityAwsRequest,
  CreateWorkspaceCloudIdentityAzureRequest,
  CreateWorkspaceCloudIdentityGcpRequest,
  CreateWorkspaceCloudIdentityResponse,
  DeleteWorkspaceCloudIdentityRequest,
  GetOrganizationCredentialProviderResponse,
  GetWorkspaceAwsRoleResponse,
  GetWorkspaceCloudIdentitiesResponse,
  ListOrganizationWebhookDeliveriesResponse,
  ListOrganizationWebhooksResponse,
  OrganizationWebhook,
  OrganizationWebhookDelivery,
  PutOrganizationCredentialProviderRequest,
  PutOrganizationCredentialProviderResponse,
  PutWorkspaceAwsRoleRequest,
  PutWorkspaceAwsRoleResponse,
  PutWorkspaceCloudIdentityAwsRequest,
  PutWorkspaceCloudIdentityAzureRequest,
  PutWorkspaceCloudIdentityGcpRequest,
  VerifyWorkspaceCloudIdentityResponse,
  OrganizationIdentityIssuerKeys,
  RotateOrganizationIdentityIssuerResponse,
  RotateWorkspaceCredentialProviderSecretResponse,
  RotateOrganizationCredentialProviderSecretResponse,
  RotateWorkspaceWebhookSecretResponse,
  RotateOrganizationWebhookSecretResponse,
  TestWorkspaceCredentialProviderResponse,
  TestWorkspaceWebhookResponse,
  UpdateOrganizationWebhookRequest,
  UpdateWorkspaceCloudIdentityAwsRequest,
  UpdateWorkspaceCloudIdentityAzureRequest,
  UpdateWorkspaceCloudIdentityGcpRequest,
  WorkspaceInheritedIntegrationsResponse,
  WorkspaceWebhook,
} from "@opengeni/contracts";

export type {
  CreateOrganizationWebhookRequest,
  CreateOrganizationWebhookResponse,
  CreateWorkspaceCloudIdentityAwsRequest,
  CreateWorkspaceCloudIdentityAzureRequest,
  CreateWorkspaceCloudIdentityGcpRequest,
  CreateWorkspaceCloudIdentityResponse,
  CreateWorkspaceWebhookRequest,
  CreateWorkspaceWebhookResponse,
  CredentialProviderRequest,
  CredentialProviderInitiatorContext,
  CredentialProviderResponse,
  CredentialProviderMcpHeaders,
  CredentialProviderMcpMaterial,
  DeleteWorkspaceCloudIdentityRequest,
  GetOrganizationCredentialProviderResponse,
  GetWorkspaceAwsRoleResponse,
  GetWorkspaceCloudIdentitiesResponse,
  GetWorkspaceCredentialProviderResponse,
  InitiatingHuman,
  IntegrationEndpointTestResult,
  IntegrationWorkspaceFilter,
  ListOrganizationWebhookDeliveriesResponse,
  ListOrganizationWebhooksResponse,
  ListWorkspaceWebhookDeliveriesResponse,
  ListWorkspaceWebhooksResponse,
  PutWorkspaceAwsRoleRequest,
  PutWorkspaceAwsRoleResponse,
  PutWorkspaceCloudIdentityAwsRequest,
  PutWorkspaceCloudIdentityAzureRequest,
  PutWorkspaceCloudIdentityGcpRequest,
  VerifyWorkspaceCloudIdentityResponse,
  OrganizationIdentityIssuerKeys,
  RotateOrganizationIdentityIssuerResponse,
  PutWorkspaceCredentialProviderRequest,
  PutWorkspaceCredentialProviderResponse,
  PutOrganizationCredentialProviderRequest,
  PutOrganizationCredentialProviderResponse,
  RotateWorkspaceCredentialProviderSecretResponse,
  RotateOrganizationCredentialProviderSecretResponse,
  RotateWorkspaceWebhookSecretResponse,
  RotateOrganizationWebhookSecretResponse,
  TestWorkspaceCredentialProviderResponse,
  TestWorkspaceWebhookResponse,
  OrganizationCredentialProvider,
  OrganizationWebhook,
  OrganizationWebhookDelivery,
  UpdateOrganizationWebhookRequest,
  UpdateWorkspaceCloudIdentityAwsRequest,
  UpdateWorkspaceCloudIdentityAzureRequest,
  UpdateWorkspaceCloudIdentityGcpRequest,
  UpdateWorkspaceWebhookRequest,
  WorkspaceAwsRole,
  WorkspaceCloudIdentity,
  WorkspaceCloudIdentityAws,
  WorkspaceCloudIdentityAzure,
  WorkspaceCloudIdentityGcp,
  WorkspaceCredentialProvider,
  WorkspaceInheritedIntegrationsResponse,
  WorkspaceTestWebhookEvent,
  WorkspaceWebhook,
  WorkspaceWebhookDelivery,
  WorkspaceWebhookEvent,
  WorkspaceWebhookEventType,
  SessionWorkspaceWebhookEvent,
  WorkspaceUsageWebhookEvent,
} from "@opengeni/contracts";
export {
  OPENGENI_DELIVERY_ID_HEADER,
  OPENGENI_EVENT_ID_HEADER,
  OPENGENI_SIGNATURE_HEADER,
  OPENGENI_TEST_REQUEST_NIL_ID,
  OPENGENI_WEBHOOK_TEST_EVENT_TYPE,
  WORKSPACE_WEBHOOK_EVENT_TYPES,
  WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE,
  signOpenGeniPayload,
  verifyOpenGeniSignature,
} from "@opengeni/contracts/workspace-integration-wire";
export type {
  AgentNotificationOrigin,
  NotificationOrigin,
  NotificationOriginFactValue,
  NotificationPlatformOriginFacts,
  NotificationPlatformOriginType,
  PlatformNotificationOrigin,
} from "@opengeni/contracts/notification-origin";
export {
  NOTIFICATION_PLATFORM_ORIGIN_TYPES,
  isKnownNotificationPlatformOriginType,
} from "@opengeni/contracts/notification-origin";

export type WorkspaceSandboxImages = { images: string[]; selected: string | null };

export class OpenGeniSignatureError extends Error {
  constructor() {
    super("Request signature verification failed");
    this.name = "OpenGeniSignatureError";
  }
}

type SignedRequest = {
  /** The exact raw request body. Parse it only after verification. */
  body: string;
  headers: Headers | Record<string, string | string[] | undefined>;
  secret: string;
  toleranceSeconds?: number;
};

function header(headers: SignedRequest["headers"], name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) {
      return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
    }
  }
  return null;
}

async function verifiedObject(input: SignedRequest): Promise<Record<string, unknown>> {
  const valid = await verifyOpenGeniSignature({
    secret: input.secret,
    body: input.body,
    signature: header(input.headers, OPENGENI_SIGNATURE_HEADER),
    ...(input.toleranceSeconds !== undefined ? { toleranceSeconds: input.toleranceSeconds } : {}),
  });
  if (!valid) throw new OpenGeniSignatureError();
  const parsed: unknown = JSON.parse(input.body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OpenGeniSignatureError();
  }
  return parsed as Record<string, unknown>;
}

/**
 * Verify and parse one webhook delivery. Delivery is at least once: dedupe on
 * `event.id` (also sent as the `OpenGeni-Event-Id` header). A `webhook.test`
 * event (from "Send test event") names no session: acknowledge it with 2xx.
 */
export async function verifyWebhookEvent(input: SignedRequest): Promise<{
  event: WorkspaceWebhookEvent;
  deliveryId: string | null;
}> {
  const event = await verifiedObject(input);
  const usageEvent =
    typeof event.type === "string" &&
    (event.type.startsWith("usage.") || event.type.startsWith("app."));
  const lane = event.lane === undefined ? "workspace" : event.lane;
  if (
    typeof event.id !== "string" ||
    typeof event.type !== "string" ||
    typeof event.workspaceId !== "string" ||
    (lane !== "workspace" && lane !== "organization") ||
    (usageEvent && lane !== "workspace") ||
    !(
      typeof event.sessionId === "string" ||
      ((event.sessionId === null || event.sessionId === undefined) &&
        ([
          "usage.threshold_reached",
          "usage.exhausted",
          "usage.period_reset",
          OPENGENI_WEBHOOK_TEST_EVENT_TYPE,
        ].includes(event.type) ||
          event.type.startsWith("recording.") ||
          event.type.startsWith("app.")))
    )
  ) {
    throw new OpenGeniSignatureError();
  }
  return {
    event: { ...event, lane } as WorkspaceWebhookEvent,
    deliveryId: header(input.headers, OPENGENI_DELIVERY_ID_HEADER),
  };
}

/**
 * Verify the exact bytes and parse a provider request, including its frozen
 * initiatorContext when sent by an upgraded worker. Provenance grants no access.
 */
export async function verifyCredentialProviderRequest(
  input: SignedRequest,
): Promise<CredentialProviderRequest> {
  const parsed = await verifiedObject(input);
  if (parsed.type !== "credentials.request" || typeof parsed.workspaceId !== "string") {
    throw new OpenGeniSignatureError();
  }
  return parsed as CredentialProviderRequest;
}

/** Identity header names, for receivers that log or dedupe. */
export const OPENGENI_WEBHOOK_HEADERS = {
  signature: OPENGENI_SIGNATURE_HEADER,
  eventId: OPENGENI_EVENT_ID_HEADER,
  deliveryId: OPENGENI_DELIVERY_ID_HEADER,
} as const;

/** Server-side integration administration is opt-in, outside the eager browser client. */
export async function getOrganizationCredentialProvider(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<GetOrganizationCredentialProviderResponse> {
  return client.requestJson(
    "GET",
    `/v1/organizations/${encodeURIComponent(organizationId)}/credential-provider`,
  );
}

/** Replace configuration; explicit filter required. Store the first returned signing secret. */
export async function putOrganizationCredentialProvider(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  request: PutOrganizationCredentialProviderRequest,
): Promise<PutOrganizationCredentialProviderResponse> {
  return client.requestJson(
    "PUT",
    `/v1/organizations/${encodeURIComponent(organizationId)}/credential-provider`,
    request,
  );
}

export async function deleteOrganizationCredentialProvider(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<void> {
  await client.requestJson<void>(
    "DELETE",
    `/v1/organizations/${encodeURIComponent(organizationId)}/credential-provider`,
    undefined,
    {},
    { responseType: "void" },
  );
}

export async function listOrganizationWebhooks(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<ListOrganizationWebhooksResponse> {
  return client.requestJson(
    "GET",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks`,
  );
}

/** Create a webhook and return its signing secret once. */
export async function createOrganizationWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  request: CreateOrganizationWebhookRequest,
): Promise<CreateOrganizationWebhookResponse> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks`,
    request,
  );
}

export async function getOrganizationWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
): Promise<OrganizationWebhook> {
  return client.requestJson(
    "GET",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}`,
  );
}

export async function updateOrganizationWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
  request: UpdateOrganizationWebhookRequest,
): Promise<OrganizationWebhook> {
  return client.requestJson(
    "PATCH",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}`,
    request,
  );
}

export async function deleteOrganizationWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
): Promise<void> {
  await client.requestJson<void>(
    "DELETE",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}`,
    undefined,
    {},
    { responseType: "void" },
  );
}

export async function listOrganizationWebhookDeliveries(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
  options: { limit?: number } = {},
): Promise<ListOrganizationWebhookDeliveriesResponse> {
  return client.requestJson(
    "GET",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}/deliveries`,
    undefined,
    options.limit !== undefined ? { limit: String(options.limit) } : {},
  );
}

/** Requeue a settled delivery with a fresh attempt budget. */
export async function redeliverOrganizationWebhookDelivery(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
  deliveryId: string,
): Promise<OrganizationWebhookDelivery> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
  );
}

export async function getWorkspaceWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  webhookId: string,
): Promise<WorkspaceWebhook> {
  return client.requestJson("GET", `/v1/workspaces/${workspaceId}/webhooks/${webhookId}`);
}

/** The workspace's AWS role and whether this deployment turned AWS roles on. */
export async function getWorkspaceAwsRole(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<GetWorkspaceAwsRoleResponse> {
  return client.requestJson("GET", `/v1/workspaces/${encodeURIComponent(workspaceId)}/aws-role`);
}

/**
 * Set the IAM role agent commands assume. Opengeni generates the external ID
 * on first save and keeps it; put it in the role's trust policy.
 */
export async function putWorkspaceAwsRole(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  request: PutWorkspaceAwsRoleRequest,
): Promise<PutWorkspaceAwsRoleResponse> {
  return client.requestJson(
    "PUT",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/aws-role`,
    request,
  );
}

/** Remove the role; adding one again issues a new external ID. */
export async function deleteWorkspaceAwsRole(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<void> {
  await client.requestJson<void>(
    "DELETE",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/aws-role`,
    undefined,
    {},
    { responseType: "void" },
  );
}

export type WorkspaceCloud = "aws" | "azure" | "gcp";

/**
 * The workspace's cloud identities (AWS role, Azure and GCP identities), and
 * what each cloud must trust: Opengeni's issuer URL and the workspace's subject.
 */
export async function getWorkspaceCloudIdentities(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<GetWorkspaceCloudIdentitiesResponse> {
  return client.requestJson(
    "GET",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities`,
  );
}

/** Set one cloud's default identity. The first save creates the organization's signing key. */
export async function putWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  ...[cloud, request]:
    | ["aws", PutWorkspaceCloudIdentityAwsRequest]
    | ["azure", PutWorkspaceCloudIdentityAzureRequest]
    | ["gcp", PutWorkspaceCloudIdentityGcpRequest]
): Promise<GetWorkspaceCloudIdentitiesResponse> {
  return client.requestJson(
    "PUT",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}`,
    request,
  );
}

export async function deleteWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  cloud: WorkspaceCloud,
  /** `expectedUpdatedAt` removes it only if it is still that version (otherwise 409). */
  request?: DeleteWorkspaceCloudIdentityRequest,
): Promise<void> {
  await client.requestJson<void>(
    "DELETE",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}`,
    request,
    {},
    { responseType: "void" },
  );
}

/**
 * Exchange the workspace's token with the cloud once and report what to fix:
 * for the identity with `identityId`, or the cloud's default.
 */
export async function verifyWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  cloud: WorkspaceCloud,
  identityId?: string,
): Promise<VerifyWorkspaceCloudIdentityResponse> {
  return client.requestJson(
    "POST",
    identityId
      ? `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}/${encodeURIComponent(identityId)}/verify`
      : `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}/verify`,
    {},
  );
}

/**
 * Add another identity of a cloud, with a name. A cloud's first identity is
 * its default; `default: true` makes a later one the default.
 */
export async function createWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  ...[cloud, request]:
    | ["aws", CreateWorkspaceCloudIdentityAwsRequest]
    | ["azure", CreateWorkspaceCloudIdentityAzureRequest]
    | ["gcp", CreateWorkspaceCloudIdentityGcpRequest]
): Promise<CreateWorkspaceCloudIdentityResponse> {
  return client.requestJson(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}`,
    request,
  );
}

/** Change one identity; `default: true` makes it its cloud's default. */
export async function updateWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  identityId: string,
  ...[cloud, request]:
    | ["aws", UpdateWorkspaceCloudIdentityAwsRequest]
    | ["azure", UpdateWorkspaceCloudIdentityAzureRequest]
    | ["gcp", UpdateWorkspaceCloudIdentityGcpRequest]
): Promise<GetWorkspaceCloudIdentitiesResponse> {
  return client.requestJson(
    "PUT",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}/${encodeURIComponent(identityId)}`,
    request,
  );
}

/** Remove one identity. A default that other identities of its cloud rely on is refused (409). */
export async function removeWorkspaceCloudIdentity(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  cloud: WorkspaceCloud,
  identityId: string,
  request?: DeleteWorkspaceCloudIdentityRequest,
): Promise<void> {
  await client.requestJson<void>(
    "DELETE",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/cloud-identities/${cloud}/${encodeURIComponent(identityId)}`,
    request,
    {},
    { responseType: "void" },
  );
}

/**
 * Rotate the organization's identity signing key: the key published ahead
 * starts signing, the old one stays published, and the documents are
 * published again to the static location when one is configured.
 */
export async function rotateOrganizationIdentityIssuer(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<RotateOrganizationIdentityIssuerResponse> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/identity/rotate`,
    {},
  );
}

/** Write the organization's issuer documents to the static location again. */
export async function publishOrganizationIdentityIssuer(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<OrganizationIdentityIssuerKeys> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/identity/publish`,
    {},
  );
}

/** Rotate immediately. Store the new secret; the old signing secret stops working. */
export async function rotateWorkspaceCredentialProviderSecret(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<RotateWorkspaceCredentialProviderSecretResponse> {
  return client.requestJson(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/credential-provider/rotate-secret`,
  );
}

export async function rotateOrganizationCredentialProviderSecret(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
): Promise<RotateOrganizationCredentialProviderSecretResponse> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/credential-provider/rotate-secret`,
  );
}

export async function rotateOrganizationWebhookSecret(
  client: Pick<OpenGeniClient, "requestJson">,
  organizationId: string,
  webhookId: string,
): Promise<RotateOrganizationWebhookSecretResponse> {
  return client.requestJson(
    "POST",
    `/v1/organizations/${encodeURIComponent(organizationId)}/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
  );
}

export async function rotateWorkspaceWebhookSecret(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  webhookId: string,
): Promise<RotateWorkspaceWebhookSecretResponse> {
  return client.requestJson(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
  );
}

/**
 * Send one signed `webhook.test` event to a workspace webhook now and return
 * what the endpoint answered. Nothing is queued or retried.
 */
export async function testWorkspaceWebhook(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
  webhookId: string,
): Promise<TestWorkspaceWebhookResponse> {
  return client.requestJson(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(webhookId)}/test`,
  );
}

/**
 * Send one signed `purpose: "test"` request to the credential provider this
 * workspace's runs use (its own, else the organization's). Only the names of
 * returned credentials come back, never their values.
 */
export async function testWorkspaceCredentialProvider(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<TestWorkspaceCredentialProviderResponse> {
  return client.requestJson(
    "POST",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/credential-provider/test`,
  );
}

/** Organization registrations that reach this workspace. Workspace administrators only. */
export async function getWorkspaceInheritedIntegrations(
  client: Pick<OpenGeniClient, "requestJson">,
  workspaceId: string,
): Promise<WorkspaceInheritedIntegrationsResponse> {
  return client.requestJson(
    "GET",
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/inherited-integrations`,
  );
}
