import {
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  VERCEL_AI_GATEWAY_CONNECTION_ROLE,
  WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN,
  WORKSPACE_ELEVENLABS_CONNECTION_ROLE,
  WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN,
  WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE,
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPENROUTER_CONNECTION_ROLE,
  WORKSPACE_OPPER_CONNECTION_DOMAIN,
  WORKSPACE_OPPER_CONNECTION_ROLE,
  opperCredentialProblem,
} from "@opengeni/config";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
  OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  type AccessGrant,
  OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY,
} from "@opengeni/contracts";
import {
  ATLASSIAN_PROVIDER_DOMAIN,
  AtlassianConnectionMetadata,
} from "@opengeni/contracts/atlassian";
import {
  GOOGLE_DRIVE_PROVIDER_DOMAIN,
  GoogleDriveConnectionMetadata,
} from "@opengeni/contracts/google-drive";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import {
  PERSONAL_GITHUB_PROVIDER_DOMAIN,
  hasReservedPersonalGitHubMetadata,
} from "@opengeni/contracts/personal-github";
import {
  type ApiRouteDeps,
  EXTERNAL_VAULT_CREDENTIAL_ROLE,
  MissingPermissionRefusal,
  ONEPASSWORD_CREDENTIAL_ROLE,
  hasPermission,
  hasReservedFikenMetadata,
  hasReservedOpenGeniSlackBotMetadata,
  requirePermission,
} from "@opengeni/core";
import {
  type WorkspaceProviderApiKeyConnectionKind,
  brokeredCredentialBundleProblem,
  encryptEnvironmentValue,
  workspaceProviderApiKeyConnectionSpec,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { createHmac } from "node:crypto";
import { stableJson } from "@opengeni/contracts/values";

/** State and helpers that several of the route groups below share. */
export function createConnectionRouteHelpers(deps: ApiRouteDeps) {
  const { settings } = deps;
  function assertIntegrationsEnabled(): void {
    if (!settings.integrationsEnabled) {
      throw new HTTPException(404, { message: "integrations are not enabled for this deployment" });
    }
  }

  return { assertIntegrationsEnabled };
}

export type ConnectionRouteHelpers = ReturnType<typeof createConnectionRouteHelpers>;

export function assertNotDirectPersonalSlackOAuth(providerDomain: string, kind: string): void {
  if (providerDomain === "slack.com" && kind === "oauth2") {
    throw new HTTPException(422, {
      message: "personal Slack credentials must use the hosted MCP OAuth flow",
    });
  }
}

export function assertNotDirectGoogleDriveOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === GOOGLE_DRIVE_PROVIDER_DOMAIN && kind === "oauth2") ||
    GoogleDriveConnectionMetadata.safeParse(metadata).success
  ) {
    throw new HTTPException(422, {
      message: "Google Drive connects through its MCP connection",
    });
  }
}

export function assertNotDirectAtlassianOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === ATLASSIAN_PROVIDER_DOMAIN && kind === "oauth2") ||
    AtlassianConnectionMetadata.safeParse(metadata).success
  ) {
    throw new HTTPException(422, {
      message: "Atlassian connects through its hosted MCP server",
    });
  }
}

export function assertNotDirectPersonalGitHubOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === PERSONAL_GITHUB_PROVIDER_DOMAIN && kind === "oauth2") ||
    hasReservedPersonalGitHubMetadata(metadata)
  ) {
    throw new HTTPException(422, {
      message: "personal GitHub credentials must use the dedicated OAuth connection flow",
    });
  }
}

export function assertNotReservedPersonalGitHubMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (hasReservedPersonalGitHubMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "personal GitHub metadata is reserved for the dedicated OAuth connection flow",
    });
  }
}

export function workspaceProviderApiKeyConnectionKind(input: {
  subjectId?: string | null;
  providerDomain: string;
  kind: string;
  metadata?: Record<string, unknown>;
}): WorkspaceProviderApiKeyConnectionKind | null {
  if (input.subjectId != null || input.kind !== "api_key") return null;
  const providerDomain = input.providerDomain.toLowerCase();
  if (
    providerDomain === "api.anthropic.com" &&
    (input.metadata?.credentialRole === "anthropic" ||
      input.metadata?.credentialRole === "claude_subscription")
  )
    return input.metadata.credentialRole;
  if (
    providerDomain === VERCEL_AI_GATEWAY_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === VERCEL_AI_GATEWAY_CONNECTION_ROLE
  ) {
    return "vercel_gateway";
  }
  if (
    providerDomain === WORKSPACE_OPENROUTER_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPENROUTER_CONNECTION_ROLE
  ) {
    return "openrouter";
  }
  if (
    providerDomain === WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_ELEVENLABS_CONNECTION_ROLE
  ) {
    return "elevenlabs";
  }
  if (
    providerDomain === WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE
  ) {
    return "openai_live";
  }
  if (
    providerDomain === WORKSPACE_OPPER_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPPER_CONNECTION_ROLE
  ) {
    return "opper";
  }
  return null;
}

/** Opper management keys are refused by inference routes; never store one as a model key. */
export function assertOpperCredential(credential: Record<string, unknown>): void {
  const apiKey = typeof credential.apiKey === "string" ? credential.apiKey : "";
  const problem = opperCredentialProblem(apiKey);
  if (problem) throw new HTTPException(422, { message: problem });
}

/**
 * A brokered api_key Connection is usable only through `headers` or
 * `placements`; anything else was previously accepted and then failed every
 * tool call with a misleading "connect an account" auth-needed notice.
 */
export function assertBrokeredApiKeyCredential(
  kind: string | undefined,
  credential: Record<string, unknown>,
): void {
  if (kind !== "api_key") return;
  const problem = brokeredCredentialBundleProblem(credential);
  if (problem) throw new HTTPException(422, { message: problem });
}

export function assertNotReservedSlackBotMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (hasReservedOpenGeniSlackBotMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "Opengeni Slack bot metadata is reserved for the dedicated connection flow",
    });
  }
}

export function assertNotReservedFikenMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (hasReservedFikenMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "Fiken connection metadata is reserved for the verified Fiken connect flows",
    });
  }
}

export function assertNotReservedOnePasswordMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  assertNotReservedExternalVaultMetadata(metadata);
  if (metadata?.credentialRole === ONEPASSWORD_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "1Password connections are created by the verified 1Password install flow",
    });
  }
}

export function assertNotReservedExternalVaultMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    metadata?.credentialRole === EXTERNAL_VAULT_CREDENTIAL_ROLE ||
    metadata?.vaultProvider !== undefined
  ) {
    throw new HTTPException(422, {
      message: "Vault connections are managed through the verified vault connection flow",
    });
  }
}

export function assertNotReservedApiIntegrationOAuthMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (metadata?.credentialRole === API_INTEGRATION_OAUTH_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "API Integration OAuth metadata is reserved for the dedicated provider flow",
    });
  }
  // Only the custom API sign-in callback writes this role, with the account
  // the authorization server reported; a pasted credential can't claim it.
  if (metadata?.credentialRole === CUSTOM_API_OAUTH_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "Custom API sign-in metadata is reserved for the custom API sign-in flow",
    });
  }
}

/**
 * Members hold `connections:write` so they can connect their own accounts and
 * add shared credentials. What the whole workspace runs on (its model-provider
 * keys and its Slack bot), and moving a shared credential to another
 * destination, stays a settings action, held by workspace admins, Personal
 * workspace owners and integration-management keys.
 */
export function requireWorkspaceIntegrationAdministration(grant: {
  permissions: Parameters<typeof hasPermission>[0];
  permissionMode?: Parameters<typeof hasPermission>[2];
}): void {
  if (!hasPermission(grant.permissions, "capabilities:manage", grant.permissionMode))
    throw new MissingPermissionRefusal("capabilities:manage");
}

/**
 * Whose connections this grant may write: `connections:write` the shared ones
 * and the caller's own, the narrow personal permission only their own.
 */
export function connectionWriteReach(grant: AccessGrant): "all" | "own" {
  if (hasPermission(grant.permissions, "connections:write", grant.permissionMode)) return "all";
  if (hasPermission(grant.permissions, PERSONAL_INTEGRATION_SETUP_PERMISSION, grant.permissionMode))
    return "own";
  requirePermission(grant, "connections:write");
  throw new MissingPermissionRefusal("connections:write");
}

export function writableSubjectId(
  requested: string | null | undefined,
  grantSubjectId: string,
): string | null {
  if (requested == null) {
    return null;
  }
  if (requested !== grantSubjectId) {
    throw new HTTPException(403, { message: "cannot write a connection for another subject" });
  }
  return requested;
}

export function encryptCredentialBundle(
  key: Uint8Array,
  credential: Record<string, unknown>,
): string {
  return encryptEnvironmentValue(key, JSON.stringify(credential));
}

export function workspaceProviderCredentialMetadata(
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const {
    [OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _openRouterOperationId,
    [OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _openRouterOperationDigest,
    [VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _operationId,
    [VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _operationDigest,
    [OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _opperOperationId,
    [OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _opperOperationDigest,
    ...effectiveMetadata
  } = metadata ?? {};
  for (const role of ["anthropic", "claude_subscription", "elevenlabs", "openai_live"]) {
    delete effectiveMetadata[`${role}CredentialOperationId`];
    delete effectiveMetadata[`${role}CredentialOperationDigest`];
  }
  if (providerKind === "openai_live") {
    // The region picks the API host the key is sent to; nothing else may.
    const region = effectiveMetadata.region ?? "us";
    if (region !== "us" && region !== "eu") {
      throw new HTTPException(422, { message: 'OpenAI live voice region must be "us" or "eu"' });
    }
    effectiveMetadata.region = region;
  }
  return {
    ...effectiveMetadata,
    credentialRole: workspaceProviderApiKeyConnectionSpec(providerKind).credentialRole,
  };
}

export function workspaceProviderCredentialRequestDigest(key: Uint8Array, value: unknown): string {
  return createHmac("sha256", key).update(stableJson(value), "utf8").digest("hex");
}
