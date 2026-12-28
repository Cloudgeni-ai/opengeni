import type { McpServerConnectionRef, Settings } from "@opengeni/config";
import { CUSTOM_API_OAUTH_CREDENTIAL_ROLE } from "@opengeni/contracts";
import {
  PERSONAL_GITHUB_PROVIDER_DOMAIN,
  PERSONAL_GITHUB_REQUESTED_SCOPES,
  PERSONAL_GITHUB_TOKEN_URL,
  PersonalGitHubConnectionMetadata,
  normalizePersonalGitHubScopes,
  personalGitHubTokenScopesAccepted,
} from "@opengeni/contracts/personal-github";
import {
  OAUTH_MAX_RESPONSE_BYTES,
  pinnedFetch,
  readResponseJsonBounded,
  readResponseTextBounded,
  undiciFetch,
  validateHttpUrl,
} from "@opengeni/network";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
  type StoredOAuthClientValues,
  effectiveConnectionOAuthClient,
  formEncodedBasicAuthorization,
  isOperatorOAuthClientMaterial,
  operatorOAuthClient,
  storedOAuthClientValues,
} from "../connection-oauth-client";
import type { CustomApiAppRefreshClient } from "../custom-api-oauth-apps";
import type { ConnectionKind, ConnectionStatus } from "@opengeni/contracts";
import type { DnsLookup, FetchLike } from "@opengeni/network";
import type { ConnectionOAuthClient } from "../connection-oauth-client";

export const REFRESH_WINDOW_MS = 60_000;

export class ConnectionRefreshHttpError extends Error {
  readonly httpStatus: number;
  readonly oauthErrorCode: string | null;

  constructor(httpStatus: number, oauthErrorCode: string | null = null, message?: string) {
    super(message ?? `connection refresh failed with HTTP ${httpStatus}`);
    this.name = "ConnectionRefreshHttpError";
    this.httpStatus = httpStatus;
    this.oauthErrorCode = oauthErrorCode;
  }
}

/**
 * The connection holds nothing to refresh with (no refresh token or token
 * endpoint, or an unusable endpoint). Retrying cannot help; a rejected access
 * token stays rejected until the person reconnects. The connection itself is
 * left as it is, since its access token may still work for other requests.
 */
export class ConnectionNotRefreshableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionNotRefreshableError";
  }
}

// The token endpoint rejecting the grant itself means re-auth is the only way
// forward. 429 (throttling) and 408 are transient despite being 4xx; network
// failures and AS 5xx are likewise retryable.
export function isPermanentRefreshError(error: unknown): error is ConnectionRefreshHttpError {
  return (
    error instanceof ConnectionRefreshHttpError &&
    error.httpStatus >= 400 &&
    error.httpStatus < 500 &&
    error.httpStatus !== 408 &&
    error.httpStatus !== 429
  );
}

export async function refreshOAuthConnectionCredential(
  cred: ConnectionCredentialForBroker,
  ref: McpServerConnectionRef,
  settings: Settings,
  transportOptions: RefreshTransportOptions = {},
  clients: RefreshClientSources = {},
): Promise<{
  credential: Record<string, unknown>;
  expiresAt: Date | null;
  grantedScopes?: string[];
  metadata?: Record<string, unknown>;
}> {
  if (cred.kind !== "oauth2") {
    return {
      credential: cred.credential,
      expiresAt: cred.expiresAt,
      grantedScopes: cred.grantedScopes,
    };
  }
  const refreshToken = stringValue((cred.credential as { refresh_token?: unknown }).refresh_token);
  const personalGitHubMetadata = PersonalGitHubConnectionMetadata.safeParse(cred.metadata);
  const personalGitHub =
    cred.providerDomain.toLowerCase() === PERSONAL_GITHUB_PROVIDER_DOMAIN &&
    personalGitHubMetadata.success;
  const stored = storedOAuthClientValues(cred.credential, cred.metadata);
  const storedTokenEndpoint = stored.tokenEndpoint;
  // The client this refresh authenticates as decides the secret, the auth
  // method and where they may be sent. A stored client ID alone never selects
  // a deployment client: an authorization server can hand out any client ID.
  const client = personalGitHub ? null : refreshClient(settings, cred, stored, clients);
  const tokenEndpoint = personalGitHub ? PERSONAL_GITHUB_TOKEN_URL : client?.tokenEndpoint;
  if (!refreshToken || !tokenEndpoint) {
    throw new ConnectionNotRefreshableError("connection has no refresh token endpoint");
  }
  if (personalGitHub && storedTokenEndpoint !== PERSONAL_GITHUB_TOKEN_URL) {
    throw new ConnectionRefreshHttpError(401, "client_unavailable");
  }
  let validatedTokenEndpoint: string;
  try {
    validatedTokenEndpoint = validateHttpUrl(tokenEndpoint, {
      label: "OAuth refresh token endpoint",
      allowLoopbackHttp: settings.environment === "local" || settings.environment === "test",
    });
  } catch {
    throw new ConnectionNotRefreshableError("connection has an invalid refresh token endpoint");
  }
  const body = new URLSearchParams();
  body.set("grant_type", "refresh_token");
  body.set("refresh_token", refreshToken);
  // Public clients (token_endpoint_auth_method "none") must identify themselves
  // in the token request body (RFC 6749 §3.2.1); grant flows persist the
  // client_id they authorized with into the bundle/metadata.
  const clientId = personalGitHub ? stored.clientId : client?.clientId;
  const clientSecret = personalGitHub
    ? settings.githubPersonalOauthClientSecret
    : client?.clientSecret;
  const authMethod =
    (personalGitHub ? stored.tokenEndpointAuthMethod : client?.authMethod) ?? "none";
  if (
    personalGitHub &&
    (!settings.githubPersonalOauthEnabled ||
      !clientId ||
      clientId !== settings.githubPersonalOauthClientId ||
      personalGitHubMetadata.data.oauthEnvironment !== settings.environment ||
      personalGitHubMetadata.data.oauthClientMarker !==
        createHash("sha256").update(clientId).digest("hex").slice(0, 32) ||
      !clientSecret)
  ) {
    throw new ConnectionRefreshHttpError(401, "client_unavailable");
  }
  if (clientId) {
    body.set("client_id", clientId);
  }
  const tokenRequestEncoding =
    stringValue(
      (cred.credential as { token_request_encoding?: unknown }).token_request_encoding,
    ) === "json"
      ? "json"
      : "form";
  const headers: Record<string, string> = {
    // GitHub (and other providers) answer form-encoded unless JSON is asked
    // for, which made every personal GitHub refresh unparseable and silent.
    accept: "application/json",
    "content-type":
      tokenRequestEncoding === "json" ? "application/json" : "application/x-www-form-urlencoded",
  };
  if (clientSecret && authMethod === "client_secret_post") {
    body.set("client_secret", clientSecret);
  } else if (clientId && clientSecret && authMethod === "client_secret_basic") {
    // A custom API sign-in app is a client an administrator registered with
    // an arbitrary server: encode as RFC 6749 section 2.3.1 says. Deployment
    // clients keep the encoding their providers already accept.
    headers.authorization = client?.formEncodedBasic
      ? formEncodedBasicAuthorization(clientId, clientSecret)
      : `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  }
  const resource =
    ref.resource ?? stringValue((cred.credential as { resource?: unknown }).resource);
  const resourceParameterSupported =
    (cred.credential as { resource_parameter_supported?: unknown }).resource_parameter_supported !==
    false;
  if (resource && resourceParameterSupported) {
    body.set("resource", resource);
  }
  const scopeParameterSupported =
    (cred.credential as { scope_parameter_supported?: unknown }).scope_parameter_supported !==
    false;
  // A grant whose provider needs the scope again on refresh (Microsoft Entra
  // ID refresh tokens span resources) recorded it when it was authorized.
  const refreshScope = stringValue((cred.credential as { refresh_scope?: unknown }).refresh_scope);
  // A custom API sign-in asks again for exactly the scopes it was signed in
  // with (its app's, such as offline_access openid profile beside the API's
  // own). The reference names only the scopes the API document declares;
  // sending those alone would drop the rest from the refreshed grant.
  const customApiSignIn = cred.metadata.credentialRole === CUSTOM_API_OAUTH_CREDENTIAL_ROLE;
  if (customApiSignIn && refreshScope && scopeParameterSupported) {
    body.set("scope", refreshScope);
  } else if (ref.scopes?.length && scopeParameterSupported) {
    body.set("scope", ref.scopes.join(" "));
  } else if (refreshScope && scopeParameterSupported) {
    body.set("scope", refreshScope);
  }
  const requestBody: BodyInit =
    tokenRequestEncoding === "json" ? JSON.stringify(Object.fromEntries(body.entries())) : body;
  const response = await pinnedFetch(
    validatedTokenEndpoint,
    {
      method: "POST",
      headers,
      body: requestBody,
      signal: refreshRequestSignal(transportOptions.signal),
    },
    settings,
    {
      fetchImpl: transportOptions.fetchImpl ?? undiciFetch,
      ...(transportOptions.dnsLookup ? { dnsLookup: transportOptions.dnsLookup } : {}),
      label: "OAuth token endpoint",
      requireHttpsOutsideLocalTest: true,
    },
  );
  if (response.status >= 300 && response.status < 400) {
    await cancelResponseBody(response);
    throw new ConnectionRefreshHttpError(response.status);
  }
  if (!response.ok) {
    throw refreshRefusal(response.status, await readOAuthRefreshErrorCode(response), {
      deploymentClient: personalGitHub || client?.deploymentClient === true,
    });
  }
  const payload = await readOAuthTokenResponse(response);
  const accessToken = stringValue(payload.access_token);
  if (!accessToken) {
    const oauthErrorCode = stringValue(payload.error);
    if (oauthErrorCode) throw refreshRefusedIn200(oauthErrorCode);
    throw new Error("connection refresh response did not include access_token");
  }
  const expiresAt = expiresAtFromTokenResponse(payload, cred.expiresAt);
  const scopeText = stringValue(payload.scope);
  // RFC 6749 section 3.3 separates scopes with spaces and allows a comma in a
  // name. A custom API sign-in follows it exactly; other providers keep the
  // comma splitting some of them rely on.
  const returnedScopes =
    scopeText?.split(customApiSignIn ? /\s+/u : /[\s,]+/).filter(Boolean) ?? [];
  // A successful Microsoft refresh proves offline access, although Microsoft
  // reports only access-token permissions in the response's scope field.
  if (
    scopeText &&
    ref.providerDomain.toLowerCase() === "graph.microsoft.com" &&
    !returnedScopes.some((scope) => scope.toLowerCase() === "offline_access")
  ) {
    returnedScopes.push("offline_access");
  }
  const refreshTokenExpiresIn = positiveSeconds(payload.refresh_token_expires_in);
  const refreshTokenExpiresAt =
    personalGitHub && refreshTokenExpiresIn
      ? new Date(Date.now() + refreshTokenExpiresIn * 1000).toISOString()
      : null;
  if (personalGitHub && scopeText && !personalGitHubTokenScopesAccepted(returnedScopes)) {
    throw new ConnectionRefreshHttpError(401, "scope_changed");
  }
  const nextCredential = {
    ...withoutExpiresAt(cred.credential),
    access_token: accessToken,
    refresh_token: stringValue(payload.refresh_token) ?? refreshToken,
    token_type:
      stringValue(payload.token_type) ??
      stringValue((cred.credential as { token_type?: unknown }).token_type) ??
      "Bearer",
    ...(expiresAt ? { expires_at: expiresAt.toISOString() } : {}),
    ...(resource ? { resource } : {}),
    ...(scopeText
      ? {
          scope:
            ref.providerDomain.toLowerCase() === "graph.microsoft.com"
              ? returnedScopes.join(" ")
              : scopeText,
        }
      : {}),
    ...(refreshTokenExpiresAt ? { refresh_token_expires_at: refreshTokenExpiresAt } : {}),
    // A custom API sign-in's credential names no real token endpoint, so a
    // release that reads no binding never refreshes it; this repairs one an
    // unreleased build of #9111 wrote with the app's endpoint.
    ...(client?.customApiApp ? { token_endpoint: CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT } : {}),
  };
  return {
    credential: nextCredential,
    expiresAt,
    ...(personalGitHub
      ? { grantedScopes: [...PERSONAL_GITHUB_REQUESTED_SCOPES] }
      : scopeText
        ? { grantedScopes: returnedScopes }
        : {}),
    // Your GitHub records what the refreshed token may do, so the identity
    // status and the console never drift from the real grant.
    ...(personalGitHub && (refreshTokenExpiresAt || scopeText)
      ? {
          metadata: PersonalGitHubConnectionMetadata.parse({
            ...personalGitHubMetadata.data,
            ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
            ...(scopeText ? { oauthScopes: normalizePersonalGitHubScopes(returnedScopes) } : {}),
          }),
        }
      : {}),
  };
}

/**
 * A token endpoint answer, JSON or form-encoded. We ask for JSON, but GitHub
 * answers form-encoded without that header (or if a proxy drops it), and an
 * unparseable success used to fail every refresh silently.
 */
async function readOAuthTokenResponse(response: Response): Promise<Record<string, unknown>> {
  const form = /application\/x-www-form-urlencoded/i.test(
    response.headers.get("content-type") ?? "",
  );
  if (!form) {
    return await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "OAuth refresh token response",
    );
  }
  const text = await readResponseTextBounded(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth refresh token response",
  );
  const payload: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const numeric = /^(expires_in|refresh_token_expires_in)$/.test(key) ? Number(value) : NaN;
    payload[key] = Number.isFinite(numeric) ? numeric : value;
  }
  return payload;
}

/** OAuth error codes that say the provider is busy, whatever status carries them. */
const BUSY_OAUTH_REFRESH_ERRORS = new Set(["slow_down", "temporarily_unavailable", "server_error"]);
/** Codes that say our client's ID or secret is wrong, not the person's grant. */
const CLIENT_OAUTH_REFRESH_ERRORS = new Set(["incorrect_client_credentials", "invalid_client"]);

/**
 * A 4xx answer whose OAuth code says the grant itself was not refused. A busy
 * provider answers again later. A deployment client's wrong or expired secret
 * is fixed by the operator for every connection at once, and reconnecting
 * would use the same secret. A connection's own registered client is
 * different: when it is refused, only a new sign-in helps.
 */
export function refreshRefusal(
  httpStatus: number,
  code: string | null,
  options: { deploymentClient: boolean },
  message?: string,
): ConnectionRefreshHttpError {
  const transient =
    code !== null &&
    (BUSY_OAUTH_REFRESH_ERRORS.has(code) ||
      (options.deploymentClient && CLIENT_OAUTH_REFRESH_ERRORS.has(code)));
  return new ConnectionRefreshHttpError(
    transient && httpStatus >= 400 && httpStatus < 500 ? 503 : httpStatus,
    code,
    message ?? `connection refresh failed with HTTP ${httpStatus}`,
  );
}

// OAuth error codes in a 200 answer that do not mean the person's grant is
// gone: the provider is busy, or our own client credentials are wrong (a
// deployment fault that reconnecting cannot fix). They stay transient.
const TRANSIENT_OAUTH_REFRESH_ERRORS = new Set([
  ...BUSY_OAUTH_REFRESH_ERRORS,
  ...CLIENT_OAUTH_REFRESH_ERRORS,
]);

/**
 * GitHub reports a refused refresh (bad_refresh_token, unauthorized_client) as
 * HTTP 200 with an OAuth error field. That is the same permanent refusal as a
 * 400, so the connection asks the person to reconnect instead of failing every
 * use while it stays active. Unknown codes count as refusals too: a refusal
 * mistaken for a passing failure is the silent outage this guards against.
 */
function refreshRefusedIn200(code: string): ConnectionRefreshHttpError {
  const safe = /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : null;
  const transient = safe !== null && TRANSIENT_OAUTH_REFRESH_ERRORS.has(safe);
  return new ConnectionRefreshHttpError(
    transient ? 503 : 400,
    safe,
    `connection refresh refused by the provider (${safe ?? "unknown error"})`,
  );
}

async function readOAuthRefreshErrorCode(response: Response): Promise<string | null> {
  try {
    const payload = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "OAuth refresh error response",
    );
    const code = stringValue(payload.error);
    return code && /^[a-z0-9_.-]{1,64}$/i.test(code) ? code : null;
  } catch {
    await cancelResponseBody(response);
    return null;
  }
}

function expiresAtFromTokenResponse(
  payload: Record<string, unknown>,
  fallback: Date | null,
): Date | null {
  const expiresAt = stringValue(payload.expires_at);
  if (expiresAt) {
    const parsed = new Date(expiresAt);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const expiresIn = positiveSeconds(payload.expires_in);
  if (expiresIn) return new Date(Date.now() + expiresIn * 1000);
  // `expires_in` is optional (RFC 6749 section 5.1). The replaced token's
  // expiry says nothing about the new one once it has passed: keeping it
  // would refresh again before every use. Unknown is what a sign-in without
  // `expires_in` records too; a rejected token then forces the refresh.
  return fallback && fallback.getTime() > Date.now() + REFRESH_WINDOW_MS ? fallback : null;
}

/** Longest lifetime recorded: past what a date can hold, a refresh would throw
 * after the provider had already replaced the refresh token. */
const MAX_LIFETIME_SECONDS = 100 * 365 * 24 * 60 * 60;

/** Seconds as a number, or as the numeric string some providers send. */
export function positiveSeconds(value: unknown): number | undefined {
  const seconds =
    typeof value === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : value;
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds, MAX_LIFETIME_SECONDS)
    : undefined;
}

function withoutExpiresAt(credential: Record<string, unknown>): Record<string, unknown> {
  const { expires_at: _replaced, ...rest } = credential;
  return rest;
}

export function stringRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw !== "string") {
      return null;
    }
    out[key] = raw;
  }
  return out;
}

type RefreshClient = {
  clientId?: string;
  clientSecret?: string;
  authMethod?: string;
  tokenEndpoint?: string;
  /** HTTP Basic with each part form-encoded first (RFC 6749 section 2.3.1). */
  formEncodedBasic?: boolean;
  /** The workspace's custom API sign-in app (`custom_api_app`). */
  customApiApp?: true;
  /** The deployment's own client; its secret comes from settings. */
  deploymentClient?: true;
};

/**
 * Clients a refresh may need that live in the database rather than settings,
 * read by the caller under the refresh lock.
 */
export type RefreshClientSources = {
  /**
   * The workspace's custom API sign-in app for a connection bound to one
   * (`custom_api_app`): null when the app is gone, absent when not read.
   */
  customApiApp?: CustomApiAppRefreshClient | null;
};

/**
 * The client values one refresh sends, from the client the connection is bound
 * to (connection-oauth-client.ts).
 *
 * A deployment client's current secret comes from settings, so a rotated
 * secret takes effect for every connection without a reconnect, and it is
 * sent only to the token endpoint recorded when the connection was authorized
 * (and, where the provider fixes it, only to that provider's origin).
 *
 * A connection's own client sends what is stored with it, except a value
 * that is a deployment client's ID or secret: an authorization server that
 * named a deployment client as its own gets no secret.
 */
function refreshClient(
  settings: Settings,
  cred: ConnectionCredentialForBroker,
  stored: StoredOAuthClientValues,
  clients: RefreshClientSources,
): RefreshClient {
  const binding = effectiveConnectionOAuthClient(settings, cred);
  if (binding.source === "custom_api_app") {
    const app = clients.customApiApp;
    if (app === undefined) {
      throw new ConnectionRefreshHttpError(
        503,
        "client_unavailable",
        "the custom API sign-in app was not read for this refresh",
      );
    }
    // The administrator removed the app (even if they set it up again, with
    // the same client or not), or replaced its client or token endpoint: this
    // refresh token belongs to a client that is gone, and only a new sign-in
    // helps.
    if (
      app === null ||
      app.generation !== binding.appGeneration ||
      binding.providerDomain !== cred.providerDomain.toLowerCase() ||
      app.clientId !== binding.clientId ||
      app.tokenEndpoint !== binding.tokenEndpoint
    ) {
      throw new ConnectionRefreshHttpError(401, "client_unavailable");
    }
    return {
      clientId: app.clientId,
      ...(app.clientSecret ? { clientSecret: app.clientSecret } : {}),
      authMethod: app.authMethod,
      tokenEndpoint: binding.tokenEndpoint,
      formEncodedBasic: true,
      customApiApp: true,
    };
  }
  if (binding.source === "connection") {
    const deploymentMaterial = isOperatorOAuthClientMaterial(settings, stored);
    return {
      ...(stored.clientId ? { clientId: stored.clientId } : {}),
      ...(stored.clientSecret && !deploymentMaterial ? { clientSecret: stored.clientSecret } : {}),
      ...(stored.tokenEndpointAuthMethod ? { authMethod: stored.tokenEndpointAuthMethod } : {}),
      ...(stored.tokenEndpoint ? { tokenEndpoint: stored.tokenEndpoint } : {}),
    };
  }
  const client = operatorOAuthClient(settings, binding.key);
  if (!client) {
    // Not configured right now; nothing the person can fix by reconnecting.
    throw new ConnectionRefreshHttpError(
      503,
      "client_unavailable",
      "the OAuth client this connection was authorized with is not configured",
    );
  }
  if (client.clientId !== binding.clientId) {
    // The deployment replaced the client; its refresh tokens belong to the old one.
    throw new ConnectionRefreshHttpError(401, "client_unavailable");
  }
  const endpointOrigin = (() => {
    try {
      return new URL(binding.tokenEndpoint).origin;
    } catch {
      return null;
    }
  })();
  // Local and test environments run providers on loopback fixtures, as the
  // connect flows' own origin pins allow there.
  const localTest = settings.environment === "local" || settings.environment === "test";
  if (
    (stored.tokenEndpoint !== undefined && stored.tokenEndpoint !== binding.tokenEndpoint) ||
    !endpointOrigin ||
    (!localTest &&
      client.tokenEndpointOrigins !== undefined &&
      !client.tokenEndpointOrigins.includes(endpointOrigin))
  ) {
    throw new ConnectionNotRefreshableError(
      "connection token endpoint does not match its OAuth client",
    );
  }
  return {
    clientId: client.clientId,
    ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
    authMethod: client.tokenEndpointAuthMethod,
    tokenEndpoint: binding.tokenEndpoint,
    deploymentClient: true,
  };
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export type ConnectionCredentialForBroker = {
  id: string;
  accountId: string;
  workspaceId: string;
  subjectId: string | null;
  providerDomain: string;
  kind: ConnectionKind;
  status: ConnectionStatus;
  credential: Record<string, unknown>;
  grantedScopes: string[];
  expiresAt: Date | null;
  lastRefreshAt: Date | null;
  version: number;
  /** Immutable execution authority generation; distinct from token refresh version. */
  authorityGeneration?: number;
  metadata: Record<string, unknown>;
  /** The connection's saved diagnostic, such as an MCP destination refusal. */
  lastError?: string | null;
  /**
   * A person added it in a workspace of their own, so there is someone who can
   * reconnect it here. Absent or false for one an embedding product set up.
   */
  addedByPerson?: boolean;
  /**
   * The OAuth client its refresh authenticates with (connection-oauth-client.ts).
   * Null or absent on rows saved before it existed.
   */
  oauthClient?: ConnectionOAuthClient | null;
};

export type RefreshTransportOptions = {
  fetchImpl?: FetchLike;
  dnsLookup?: DnsLookup;
  /** The refresh lease's deadline: nothing is sent, and no answer awaited, after it. */
  signal?: AbortSignal;
};

/** One token request's own timeout, cut short by the refresh lease's deadline. */
export function refreshRequestSignal(deadline: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(CONNECTION_REFRESH_TIMEOUT_MS);
  return deadline ? AbortSignal.any([timeout, deadline]) : timeout;
}

export const CONNECTION_REFRESH_TIMEOUT_MS = 10_000;
