import type { Settings } from "@opengeni/config";
import type { ConnectionOwnership, OAuthStartRequest } from "@opengeni/contracts";
import type { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import type { Database } from "@opengeni/db";
import type { McpAuthorizationServerMetadata, McpOAuthDiscoveryMode } from "@opengeni/network";
import type { Observability } from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";
import type { finishCapabilityAfterConnect } from "../connect-capability-finish";
import type { OAuthStateBrowserBinding } from "../oauth-browser-binding";
import type { OAuthProviderProfile } from "../oauth-profiles";

export type OAuthClientDeps = {
  db: Database;
  settings: Settings;
  observability?: Observability | undefined;
  oauthStartDeadlineMs?: number | undefined;
  oauthCallbackDeadlineMs?: number | undefined;
  /** Stores a custom server's logo when the callback turns it on. */
  mcpServerLogoStorage?: Parameters<typeof finishCapabilityAfterConnect>[0]["mcpServerLogoStorage"];
};

export type OAuthStartContext = {
  /** Server-selected dedicated adapter identity; never copied from request metadata. */
  integrationKey?: "gmail" | "google-drive" | "google-calendar" | "slack-personal";
  connectAttemptId?: string;
  externalContinuation?: ExternalActorContinuation;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  /**
   * False for every principal that cannot own a personal Connection (API keys,
   * the configured key, services, agent attempts). Resolved by the route from
   * the live authenticated principal, never inferred here.
   */
  personalOwnershipAllowed: boolean;
  /** How the callback proves it finishes in the starter's browser (oauth-browser-binding.ts). */
  browserBinding: OAuthStateBrowserBinding;
  requestUrl: string;
  payload: OAuthStartRequest;
};

export type OAuthCallbackResult = {
  redirectTo: string;
  exactReturn?: boolean;
};

export type AuthorizationServerMetadata = McpAuthorizationServerMetadata;

export type OAuthDiscoveryMode = McpOAuthDiscoveryMode | "provider_oauth_metadata";

export type OAuthClientRegistration = {
  method: "operator" | "manual" | "cimd" | "dcr";
  issuer: string;
  authorizationServer: string;
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  /** For `operator`: the configured client's key (connection-oauth-client.ts). */
  operatorKey?: string;
  /**
   * For `operator`: false when the configured client turns off the RFC 8707
   * `resource` parameter (`sendResourceParameter` in
   * OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON). Undefined keeps the profile's.
   */
  sendResourceParameter?: boolean;
};

export type OAuthStatePayload = {
  integrationKey?: "gmail" | "google-drive" | "google-calendar" | "slack-personal";
  connectAttemptId?: string;
  /** The catalog capability the callback turns on (connect-capability-finish.ts). */
  capabilityId?: string;
  externalContinuation?: ExternalActorContinuation;
  returnUrl?: string;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  ownership: ConnectionOwnership;
  /** Signed proof that a live managed human authorized personal ownership. */
  personalOwnerVerified: boolean;
  /** Absent only on states minted before browser binding. */
  browserProof?: OAuthStateBrowserBinding["browserProof"];
  browserBinding?: string;
  providerDomain: string;
  mcpUrl: string;
  resource: string;
  requestedScopes: string[];
  authorizeScopes: string[];
  /**
   * Added access this sign-in asked for that the account didn't hold yet (a
   * step-up). Only these must be granted; a plain reconnect may narrow.
   */
  stepUpScopes?: string[];
  encryptedPkceVerifier: string;
  clientId: string;
  tokenEndpoint: string;
  authorizationServer: string;
  issuer: string;
  discoveryMode: OAuthDiscoveryMode;
  discoveryMetadataSha256?: string;
  protectedResourceMetadataUrl?: string;
  authorizationServerMetadataUrl?: string;
  /** OpenID Connect endpoints the authorization server advertised, for the
   * generic account identity. Absent on older states and non-OIDC servers. */
  oidcUserinfoEndpoint?: string;
  oidcJwksUri?: string;
  /** Sent with an OpenID Connect request; a returned id_token must carry it. */
  oidcNonce?: string;
  clientRegistrationMethod: OAuthClientRegistration["method"];
  tokenEndpointAuthMethod: OAuthClientRegistration["tokenEndpointAuthMethod"];
  resourceParameterSupported: boolean;
  encryptedClientSecret?: string;
  returnPath: string;
  connectionId?: string;
  connectionVersion?: number;
  /** The connector moved since `connectionId` signed in; this renews it at the new address. */
  connectorMoved?: boolean;
  nonce: string;
  iat: number;
};

export type TokenResponse = {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: Date | null;
  scopeText?: string;
  raw: Record<string, unknown>;
};

export function normalizedIssuerKey(value: string): string {
  return value.replace(/\/+$/, "");
}

export function assertProfileOwnership(
  profile: OAuthProviderProfile | null,
  ownership: ConnectionOwnership,
): void {
  if (profile?.requiredOwnership && ownership !== profile.requiredOwnership.ownership)
    throw new HTTPException(422, { message: profile.requiredOwnership.message });
}

export function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? uniqueStrings(value.filter((entry): entry is string => typeof entry === "string"))
    : [];
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function requiredString(value: unknown, field: string): string {
  const result = stringValue(value);
  if (!result) {
    throw new HTTPException(400, {
      message: `invalid OAuth state: missing ${field}`,
    });
  }
  return result;
}
