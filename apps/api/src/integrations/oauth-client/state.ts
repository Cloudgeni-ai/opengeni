import type { Settings } from "@opengeni/config";
import type { ConnectionOwnership } from "@opengeni/contracts";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import { requireEnvironmentEncryption } from "@opengeni/core";
import { type Database, decryptEnvironmentValue } from "@opengeni/db";
import { inspectSignedState, readSignedState } from "@opengeni/github";
import { HTTPException } from "hono/http-exception";
import { personalOwnerVerifiedInState } from "../../connection-ownership";
import { oauthStateBrowserBinding } from "../oauth-browser-binding";
import {
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
  builtInOAuthProfileFor,
} from "../oauth-profiles";
import { safeReturnPath } from "../oauth-return-path";
import {
  oauthStateTtlMs,
  requireIntegrationsStateSecret,
  resolveOAuthStateReference,
} from "../oauth-state-reference";
import { tenantIssuerTemplate } from "./account-identity";
import { type OAuthCallbackDeadline, runCallbackDatabaseStage } from "./callback-deadline";
import { tokenAuthMethod } from "./client-registration";
import { assertDiscoveredAuthorizationServer } from "./discovery";
import { oauthEndpointUrl } from "./endpoints";
import {
  type OAuthCallbackResult,
  type OAuthClientRegistration,
  type OAuthDiscoveryMode,
  type OAuthStatePayload,
  assertProfileOwnership,
  normalizedIssuerKey,
  requiredString,
  stringArray,
  stringValue,
} from "./types";

/**
 * Workspace-free landing for a callback whose state names no trustworthy
 * workspace. The web app resolves it to the viewer's current workspace
 * integrations page and keeps the callback outcome parameters.
 */
export const INTEGRATIONS_FALLBACK_PATH = "/integrations";

const WORKSPACE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The web integrations page for one workspace (the Plugins surface). */
export function workspaceIntegrationsPath(workspaceId: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/plugins`;
}

/**
 * The integrations page for a workspace id read from untrusted input (a URL
 * parameter or an unverified-age state), or null unless it is a workspace UUID.
 * A link target only: it grants nothing.
 */
export function workspaceIntegrationsPathForUntrusted(candidate: unknown): string | null {
  return typeof candidate === "string" && WORKSPACE_ID_PATTERN.test(candidate)
    ? workspaceIntegrationsPath(candidate)
    : null;
}

/**
 * Where a callback returns, and why, when its own signed state is unusable.
 *
 * A correctly signed state still names its workspace, even when it is too old
 * or its flow rejected it, so the browser returns to that workspace's
 * integrations page; an aged one is reported as expired. Anything unsigned,
 * tampered, or signed with another secret returns to
 * {@link INTEGRATIONS_FALLBACK_PATH}. Display routing only: nothing here
 * authorizes, resumes, or replays the callback.
 *
 * A provider that refuses authorization may redirect with only `error` and
 * no `state` (Fiken does when the user is not approved for the app). That
 * callback failed at the provider, not because the link was stale, so the
 * provider's refusal is reported instead of a state reason.
 */
export function oauthStateFailureReturn(
  settings: Settings,
  rawState: string | undefined,
  options: { providerError?: string | undefined; nowMs?: number } = {},
): { returnPath: string; reason: OAuthStateFailureReason } {
  const nowMs = options.nowMs ?? Date.now();
  let payload: ReturnType<typeof inspectSignedState> = null;
  try {
    payload = rawState
      ? inspectSignedState(rawState, requireIntegrationsStateSecret(settings))
      : null;
  } catch {
    payload = null;
  }
  const providerError = options.providerError?.trim();
  return {
    returnPath:
      workspaceIntegrationsPathForUntrusted(payload?.workspaceId) ?? INTEGRATIONS_FALLBACK_PATH,
    reason: providerError
      ? providerError === "access_denied"
        ? "provider_denied"
        : "provider_error"
      : payload !== null && nowMs - payload.iat * 1000 > oauthStateTtlMs
        ? "state_expired"
        : "state_invalid",
  };
}

export type OAuthStateFailureReason =
  | "state_expired"
  | "state_invalid"
  | "provider_denied"
  | "provider_error";

export function exactExternalReturnUrl(raw: string): string {
  if (!raw || raw.length > 4096 || /[\u0000-\u0020\u007f]/.test(raw))
    throw new HTTPException(422, { message: "invalid external OAuth returnUrl" });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HTTPException(422, { message: "invalid external OAuth returnUrl" });
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new HTTPException(422, { message: "invalid external OAuth returnUrl" });
  return raw;
}

export function callbackStateResult(
  state: OAuthStatePayload | null,
  status: Parameters<typeof callbackReturnPath>[1],
  details: Parameters<typeof callbackReturnPath>[2],
): OAuthCallbackResult {
  if ((state?.externalContinuation || state?.connectAttemptId) && state.returnUrl)
    return { redirectTo: state.returnUrl, exactReturn: true };
  return {
    redirectTo: callbackReturnPath(
      state?.returnPath ?? INTEGRATIONS_FALLBACK_PATH,
      status,
      details,
    ),
  };
}

export function integrationBaseUrl(publicBaseUrl: string | undefined, requestUrl: string): string {
  return (publicBaseUrl ?? new URL(requestUrl).origin).replace(/\/+$/, "");
}

export async function resolveMcpOAuthState(
  db: Database,
  settings: Settings,
  state: string,
  deadline: OAuthCallbackDeadline,
): Promise<OAuthStatePayload> {
  const full = await runCallbackDatabaseStage(deadline, "state_verify", db, (scopedDb) =>
    resolveOAuthStateReference(scopedDb, settings, state),
  );
  return readOAuthState(full ?? state, settings);
}

function readOAuthState(state: string, settings: Settings): OAuthStatePayload {
  const payload = readSignedState(state, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload) {
    throw new HTTPException(400, { message: "invalid or expired OAuth state" });
  }
  if (
    payload.integrationKey !== undefined &&
    payload.integrationKey !== "gmail" &&
    payload.integrationKey !== "google-drive" &&
    payload.integrationKey !== "google-calendar" &&
    payload.integrationKey !== "slack-personal"
  ) {
    throw new HTTPException(400, { message: "invalid OAuth integration identity" });
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const iat = numberValue(payload.iat);
  if (iat === undefined || nowSeconds - iat > oauthStateTtlMs / 1000 || nowSeconds < iat) {
    throw new HTTPException(400, { message: "invalid or expired OAuth state" });
  }
  const resource = requiredString(payload.resource, "state.resource");
  const encodedDiscoveryMode = stringValue(payload.discoveryMode);
  const discoveryMode = discoveryModeValue(encodedDiscoveryMode);
  const discoveryMetadataSha256 = stringValue(payload.discoveryMetadataSha256);
  if (
    encodedDiscoveryMode &&
    (!discoveryMetadataSha256 || !/^[0-9a-f]{64}$/.test(discoveryMetadataSha256))
  ) {
    throw new HTTPException(400, { message: "invalid OAuth discovery state" });
  }
  const protectedResourceMetadataUrl = stringValue(payload.protectedResourceMetadataUrl);
  const authorizationServerMetadataUrl = stringValue(payload.authorizationServerMetadataUrl);
  const oidcUserinfoEndpoint = stringValue(payload.oidcUserinfoEndpoint);
  const oidcJwksUri = stringValue(payload.oidcJwksUri);
  const oidcNonce = stringValue(payload.oidcNonce);
  if (
    encodedDiscoveryMode &&
    (!authorizationServerMetadataUrl ||
      (discoveryMode === "rfc9728_protected_resource" && !protectedResourceMetadataUrl) ||
      (discoveryMode !== "rfc9728_protected_resource" && protectedResourceMetadataUrl))
  ) {
    throw new HTTPException(400, { message: "invalid OAuth discovery provenance state" });
  }
  const resourceParameterSupported = payload.resourceParameterSupported !== false;
  if (discoveryMode === "legacy_2025_03_26_metadata" && resourceParameterSupported) {
    throw new HTTPException(400, { message: "invalid legacy OAuth resource parameter state" });
  }
  const ownership = connectionOwnership(payload.ownership);
  if (!ownership) {
    throw new HTTPException(400, {
      message: "missing or invalid OAuth ownership; restart connection setup",
    });
  }
  const parsed = {
    accountId: requiredString(payload.accountId, "state.accountId"),
    workspaceId: requiredString(payload.workspaceId, "state.workspaceId"),
    subjectId: requiredString(payload.subjectId, "state.subjectId"),
    ...(stringValue(payload.encryptedExternalContinuation)
      ? {
          externalContinuation: ExternalActorContinuation.parse(
            JSON.parse(
              decryptEnvironmentValue(
                requireEnvironmentEncryption(settings),
                requiredString(payload.encryptedExternalContinuation, "state.externalContinuation"),
              ),
            ),
          ),
        }
      : {}),
    ...(payload.returnUrl !== undefined
      ? { returnUrl: exactExternalReturnUrl(requiredString(payload.returnUrl, "state.returnUrl")) }
      : {}),
    ...(stringValue(payload.connectAttemptId)
      ? { connectAttemptId: requiredString(payload.connectAttemptId, "state.connectAttemptId") }
      : {}),
    ...(stringValue(payload.capabilityId)
      ? { capabilityId: stringValue(payload.capabilityId)! }
      : {}),
    ownership,
    // Absent on a legacy state, which therefore cannot land a personal owner.
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    ...oauthStateBrowserBinding(payload),
    ...(payload.integrationKey
      ? {
          integrationKey: payload.integrationKey as
            | "gmail"
            | "google-drive"
            | "google-calendar"
            | "slack-personal",
        }
      : {}),
    providerDomain: requiredString(payload.providerDomain, "state.providerDomain"),
    mcpUrl: stringValue(payload.mcpUrl) ?? resource,
    resource,
    requestedScopes: stringArray(payload.requestedScopes),
    authorizeScopes: stringArray(payload.authorizeScopes),
    ...(Array.isArray(payload.stepUpScopes)
      ? { stepUpScopes: stringArray(payload.stepUpScopes) }
      : {}),
    encryptedPkceVerifier: requiredString(
      payload.encryptedPkceVerifier,
      "state.encryptedPkceVerifier",
    ),
    clientId: requiredString(payload.clientId, "state.clientId"),
    tokenEndpoint: oauthEndpointUrl(
      requiredString(payload.tokenEndpoint, "state.tokenEndpoint"),
      settings,
      "OAuth token endpoint",
    ),
    authorizationServer: oauthEndpointUrl(
      requiredString(payload.authorizationServer, "state.authorizationServer"),
      settings,
      "OAuth authorization server",
    ).replace(/\/+$/, ""),
    issuer: oauthEndpointUrl(
      requiredString(payload.issuer, "state.issuer"),
      settings,
      "OAuth issuer",
    ),
    discoveryMode,
    ...(discoveryMetadataSha256 ? { discoveryMetadataSha256 } : {}),
    ...(protectedResourceMetadataUrl
      ? {
          protectedResourceMetadataUrl: oauthEndpointUrl(
            protectedResourceMetadataUrl,
            settings,
            "OAuth protected resource metadata",
          ),
        }
      : {}),
    ...(authorizationServerMetadataUrl
      ? {
          authorizationServerMetadataUrl: oauthEndpointUrl(
            authorizationServerMetadataUrl,
            settings,
            "OAuth authorization server metadata",
          ),
        }
      : {}),
    ...(oidcUserinfoEndpoint
      ? {
          oidcUserinfoEndpoint: oauthEndpointUrl(
            oidcUserinfoEndpoint,
            settings,
            "OpenID Connect userinfo endpoint",
          ),
        }
      : {}),
    ...(oidcJwksUri
      ? { oidcJwksUri: oauthEndpointUrl(oidcJwksUri, settings, "OpenID Connect JWKS") }
      : {}),
    ...(oidcNonce ? { oidcNonce } : {}),
    clientRegistrationMethod: registrationMethod(payload.clientRegistrationMethod),
    tokenEndpointAuthMethod: tokenAuthMethod(stringValue(payload.tokenEndpointAuthMethod), false),
    // States minted before provider-specific compatibility was introduced used
    // the RFC 8707 resource parameter.
    resourceParameterSupported,
    ...(stringValue(payload.encryptedClientSecret)
      ? { encryptedClientSecret: stringValue(payload.encryptedClientSecret)! }
      : {}),
    returnPath: safeReturnPath(stringValue(payload.returnPath) ?? "/integrations"),
    nonce: requiredString(payload.nonce, "state.nonce"),
    iat,
  };
  const connectionId = stringValue(payload.connectionId);
  const connectionVersion = numberValue(payload.connectionVersion);
  assertProfileOwnership(builtInOAuthProfileFor(parsed), parsed.ownership);
  if (
    parsed.integrationKey === "google-drive" &&
    (parsed.mcpUrl !== OFFICIAL_DRIVE_MCP_URL ||
      parsed.resource !== OFFICIAL_DRIVE_MCP_URL ||
      parsed.providerDomain !== "drivemcp.googleapis.com" ||
      parsed.ownership !== "personal" ||
      builtInOAuthProfileFor(parsed)?.key !== "official-drive")
  ) {
    throw new HTTPException(400, { message: "invalid Google Drive OAuth integration identity" });
  }
  if (
    parsed.integrationKey === "google-calendar" &&
    (parsed.mcpUrl !== OFFICIAL_GOOGLE_CALENDAR_MCP_URL ||
      parsed.resource !== OFFICIAL_GOOGLE_CALENDAR_MCP_URL ||
      parsed.providerDomain !== "calendarmcp.googleapis.com" ||
      parsed.ownership !== "personal" ||
      builtInOAuthProfileFor(parsed)?.key !== "official-google-calendar")
  ) {
    throw new HTTPException(400, {
      message: "invalid Google Calendar OAuth integration identity",
    });
  }
  if (Boolean(connectionId) !== Boolean(connectionVersion)) {
    throw new HTTPException(400, { message: "invalid OAuth reconnect state" });
  }
  if (
    parsed.discoveryMode === "legacy_2025_03_26_metadata" &&
    (normalizedIssuerKey(parsed.authorizationServer) !== normalizedIssuerKey(parsed.issuer) ||
      new URL(parsed.resource).origin !== new URL(parsed.issuer).origin)
  ) {
    throw new HTTPException(400, { message: "invalid OAuth discovery binding state" });
  }
  const fixedProfile = builtInOAuthProfileFor(parsed);
  const fixed = fixedProfile?.fixedAuthorizationServer;
  if (parsed.discoveryMode === "provider_oauth_metadata" && fixed) {
    if (
      !fixedProfile.match.mcpUrl?.(parsed.mcpUrl) ||
      parsed.resource !== parsed.mcpUrl ||
      parsed.providerDomain !== new URL(parsed.mcpUrl).hostname ||
      tenantIssuerTemplate(parsed.issuer) !== fixed.issuer ||
      tenantIssuerTemplate(parsed.authorizationServer) !== fixed.issuer ||
      parsed.authorizationServerMetadataUrl !== fixed.metadataUrl ||
      parsed.resourceParameterSupported
    ) {
      throw new HTTPException(400, { message: "invalid provider OAuth discovery binding state" });
    }
    assertDiscoveredAuthorizationServer(
      settings,
      { ...parsed, authorizationEndpoint: parsed.tokenEndpoint },
      fixedProfile,
      parsed.providerDomain,
    );
  } else if (parsed.discoveryMode === "provider_oauth_metadata") {
    const profile = builtInOAuthProfileFor(parsed);
    const discovery = profile?.providerOAuthDiscovery;
    if (
      !discovery ||
      parsed.mcpUrl !== profile?.requireExactMcpUrl?.url ||
      parsed.resource !== parsed.mcpUrl ||
      parsed.providerDomain !== profile?.postDiscoveryProviderDomain?.domain ||
      normalizedIssuerKey(parsed.issuer) !== discovery.issuer ||
      parsed.authorizationServer !== discovery.issuer ||
      parsed.authorizationServerMetadataUrl !== discovery.metadataUrl ||
      parsed.resourceParameterSupported
    ) {
      throw new HTTPException(400, { message: "invalid provider OAuth discovery binding state" });
    }
    assertDiscoveredAuthorizationServer(
      settings,
      { ...parsed, authorizationEndpoint: discovery.issuer },
      profile!,
      parsed.providerDomain,
    );
  }
  return {
    ...parsed,
    ...(parsed.discoveryMode === "provider_oauth_metadata" && !fixed
      ? { issuer: normalizedIssuerKey(parsed.issuer) }
      : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(connectionVersion !== undefined ? { connectionVersion } : {}),
    ...(connectionId && payload.connectorMoved === true ? { connectorMoved: true } : {}),
  };
}

function discoveryModeValue(value: string | undefined): OAuthDiscoveryMode {
  if (!value) {
    // Every state minted before discovery modes existed used RFC 9728 PRM.
    return "rfc9728_protected_resource";
  }
  if (
    value === "rfc9728_protected_resource" ||
    value === "legacy_2025_03_26_metadata" ||
    value === "provider_oauth_metadata"
  ) {
    return value;
  }
  throw new HTTPException(400, { message: "invalid OAuth discovery mode state" });
}

function connectionOwnership(value: unknown): ConnectionOwnership | undefined {
  return value === "workspace" || value === "personal" ? value : undefined;
}

export function callbackReturnPath(
  returnPath: string,
  status: "success" | "error",
  params: Record<string, string>,
): string {
  const url = new URL(returnPath, "https://opengeni.local");
  url.searchParams.set("integration_oauth", status);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  // Defense in depth: a `//host` pathname becomes a protocol-relative absolute
  // Location — an open redirect from the unauthenticated callback.
  if (url.pathname.startsWith("//")) {
    const fallback = new URL(INTEGRATIONS_FALLBACK_PATH, "https://opengeni.local");
    fallback.search = url.search;
    return `${fallback.pathname}${fallback.search}`;
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function registrationMethod(value: unknown): OAuthClientRegistration["method"] {
  if (value === "operator" || value === "manual" || value === "cimd" || value === "dcr") {
    return value;
  }
  throw new HTTPException(400, { message: "invalid OAuth state" });
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
