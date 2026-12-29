import {
  type IntegrationOAuthClientConfig,
  type Settings,
  findIntegrationsOauthClientEntry,
  parseIntegrationsOauthClientsJson,
} from "@opengeni/config";
import type { OAuthStartRequest } from "@opengeni/contracts";
import { oauthProviderRefusal } from "@opengeni/contracts/connect";
import { requireEnvironmentEncryption } from "@opengeni/core";
import {
  type Database,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  integrationsOperatorOAuthClientKey,
  loadIntegrationOAuthClient,
  replaceIntegrationOAuthClientIfCurrent,
  storeIntegrationOAuthClient,
} from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import {
  OAUTH_MAX_RESPONSE_BYTES,
  pinnedFetch,
  readResponseJsonBounded,
  readResponseTextBounded,
} from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { randomUUID } from "node:crypto";
import {
  DEPLOYMENT_MANAGED_CLIENTS,
  type OAuthProviderProfile,
  builtInOAuthProfileFor,
  deploymentManagedClientFor,
} from "../oauth-profiles";
import { pkceChallenge, randomPkceVerifier } from "./authorize-url";
import { oauthEndpointUrl } from "./endpoints";
import {
  OAuthProviderRefusalError,
  cancelResponseBody,
  fetchOAuth,
  readOAuthProviderError,
} from "./start-deadline";
import {
  type AuthorizationServerMetadata,
  type OAuthClientRegistration,
  type OAuthDiscoveryMode,
  type OAuthStartContext,
  type OAuthStatePayload,
  normalizedIssuerKey,
  stringArray,
  stringValue,
  uniqueStrings,
} from "./types";

export async function registerOAuthClient(
  db: Database,
  settings: Settings,
  as: AuthorizationServerMetadata,
  metadataUrl: string,
  redirectUri: string,
  scopes: string[],
  manual: OAuthStartRequest["oauthClient"],
  profile: OAuthProviderProfile,
  signal: AbortSignal,
  acquisition: Pick<OAuthStartContext, "accountId" | "workspaceId" | "integrationKey">,
): Promise<OAuthClientRegistration> {
  // A profile that names its deployment client uses exactly that client.
  const deploymentClient = profile.requireDeploymentClient
    ? deploymentManagedClientFor(settings, profile.requireDeploymentClient.key)
    : null;
  if (deploymentClient && profile.requireDeploymentClient) {
    return {
      method: "operator",
      issuer: as.issuer,
      authorizationServer: as.authorizationServer,
      ...deploymentClient,
      operatorKey: profile.requireDeploymentClient.key,
    };
  }
  const operator = operatorClientForAs(settings, as);
  if (operator) {
    return operator;
  }
  const selfRegistration = preferredOAuthSelfRegistration(as, profile.clientSource);
  if (selfRegistration === "dcr") {
    return await getOrCreateDynamicClientRegistration(
      db,
      settings,
      as,
      redirectUri,
      scopes,
      signal,
      acquisition,
    );
  }
  if (selfRegistration === "cimd") {
    return {
      method: "cimd",
      issuer: as.issuer,
      authorizationServer: as.authorizationServer,
      clientId: metadataUrl,
      tokenEndpointAuthMethod: "none",
    };
  }
  if (manual) {
    return {
      method: "manual",
      issuer: as.issuer,
      authorizationServer: as.authorizationServer,
      clientId: manual.clientId,
      ...(manual.clientSecret ? { clientSecret: manual.clientSecret } : {}),
      tokenEndpointAuthMethod: tokenAuthMethod(
        manual.tokenEndpointAuthMethod,
        Boolean(manual.clientSecret),
      ),
    };
  }
  return await getOrCreateDynamicClientRegistration(
    db,
    settings,
    as,
    redirectUri,
    scopes,
    signal,
    acquisition,
  );
}

export function preferredOAuthSelfRegistration(
  as: Pick<
    AuthorizationServerMetadata,
    "clientIdMetadataDocumentSupported" | "registrationEndpoint"
  >,
  clientSource: OAuthProviderProfile["clientSource"],
): "cimd" | "dcr" | null {
  if (clientSource === "dcr") return "dcr";
  if (clientSource === "cimd" && as.clientIdMetadataDocumentSupported) return "cimd";
  // DCR produces an authorization-server-issued client id and is therefore the
  // interoperable default whenever the server advertises both registration
  // mechanisms. A reviewed provider profile may explicitly force CIMD for a
  // server whose registration endpoint is unsuitable.
  if (clientSource !== "cimd" && as.registrationEndpoint) return "dcr";
  if (as.clientIdMetadataDocumentSupported) return "cimd";
  return null;
}

async function getOrCreateDynamicClientRegistration(
  db: Database,
  settings: Settings,
  as: AuthorizationServerMetadata,
  redirectUri: string,
  scopes: string[],
  signal: AbortSignal,
  acquisition: Pick<OAuthStartContext, "accountId" | "workspaceId" | "integrationKey">,
): Promise<OAuthClientRegistration> {
  const storedClient = await loadIntegrationOAuthClient(db, settings, as.issuer);
  if (
    storedClient &&
    storedDcrClientSatisfiesPolicy(storedClient, as, redirectUri, scopes) &&
    // A provider can delete a client it registered (Supabase does), and then
    // every new Connect would end on its "unknown client" page. Register again
    // instead, replacing exactly this stored client below.
    !(await authorizationServerForgotClient(settings, {
      authorizationEndpoint: as.authorizationEndpoint,
      clientId: storedClient.clientId,
      redirectUri,
      scopes,
      signal,
    }))
  ) {
    return {
      method: "dcr",
      issuer: storedClient.issuer,
      authorizationServer: storedClient.authorizationServer,
      clientId: storedClient.clientId,
      ...(storedClient.clientSecret ? { clientSecret: storedClient.clientSecret } : {}),
      tokenEndpointAuthMethod: tokenAuthMethod(
        storedClient.tokenEndpointAuthMethod,
        Boolean(storedClient.clientSecret),
      ),
    };
  }
  if (!as.registrationEndpoint) {
    throw new HTTPException(422, {
      message: "manual OAuth client credentials are required for this authorization server",
    });
  }
  await withOrganizationIntegrationAcquisition(
    db,
    acquisition,
    [acquisition.integrationKey ?? "custom:mcp"],
    async () => {},
  );
  const dcr = await dynamicClientRegistration(settings, as, redirectUri, scopes, signal);
  const key = dcr.clientSecret ? requireEnvironmentEncryption(settings) : null;
  const storeInput = {
    issuer: as.issuer,
    authorizationServer: as.authorizationServer,
    clientId: dcr.clientId,
    clientSecretEncrypted:
      dcr.clientSecret && key ? encryptEnvironmentValue(key, dcr.clientSecret) : null,
    tokenEndpointAuthMethod: dcr.tokenEndpointAuthMethod,
    metadata: registrationMetadata(as, redirectUri, scopes),
  };
  // Registration has already happened outside this transaction. Fence only the
  // durable client credential; a restriction racing DCR must not persist it.
  return withOrganizationIntegrationAcquisition(
    db,
    acquisition,
    [acquisition.integrationKey ?? "custom:mcp"],
    async (tx) => {
      if (storedClient) {
        const replaced = await replaceIntegrationOAuthClientIfCurrent(tx, {
          ...storeInput,
          expectedClientId: storedClient.clientId,
        });
        if (replaced?.clientId === dcr.clientId) {
          return dcr;
        }
        return await loadCompatibleDcrWinner(tx, settings, as, redirectUri, scopes);
      }
      const storedWinner = await storeIntegrationOAuthClient(tx, storeInput);
      if (storedWinner.clientId === dcr.clientId) {
        return dcr;
      }
      const winner = await loadIntegrationOAuthClient(tx, settings, as.issuer);
      if (winner && storedDcrClientSatisfiesPolicy(winner, as, redirectUri, scopes)) {
        return dcrRegistrationFromStored(winner);
      }
      if (winner) {
        const replaced = await replaceIntegrationOAuthClientIfCurrent(tx, {
          ...storeInput,
          expectedClientId: winner.clientId,
        });
        if (replaced?.clientId === dcr.clientId) {
          return dcr;
        }
      }
      return await loadCompatibleDcrWinner(tx, settings, as, redirectUri, scopes);
    },
  );
}

function storedDcrClientSatisfiesPolicy(
  stored: {
    authorizationServer: string;
    metadata: Record<string, unknown>;
  },
  as: AuthorizationServerMetadata,
  redirectUri: string,
  scopes: string[],
): boolean {
  return (
    stored.authorizationServer === as.authorizationServer &&
    stringValue(stored.metadata.registrationEndpoint) === as.registrationEndpoint &&
    stringValue(stored.metadata.authorizationEndpoint) === as.authorizationEndpoint &&
    stringValue(stored.metadata.tokenEndpoint) === as.tokenEndpoint &&
    stringValue(stored.metadata.redirectUri) === redirectUri &&
    registeredScopesMatch(stored.metadata, scopes)
  );
}

function registeredScopesMatch(metadata: Record<string, unknown>, scopes: string[]): boolean {
  return stableScopeKey(stringArray(metadata.registeredScopes)) === stableScopeKey(scopes);
}

function stableScopeKey(scopes: string[]): string {
  return uniqueStrings(scopes).sort().join(" ");
}

function registrationMetadata(
  as: AuthorizationServerMetadata,
  redirectUri: string,
  scopes: string[],
): Record<string, unknown> {
  return {
    registrationEndpoint: as.registrationEndpoint,
    authorizationEndpoint: as.authorizationEndpoint,
    tokenEndpoint: as.tokenEndpoint,
    redirectUri,
    registeredAt: new Date().toISOString(),
    registeredScopes: uniqueStrings(scopes),
  };
}

async function loadCompatibleDcrWinner(
  db: Database,
  settings: Settings,
  as: AuthorizationServerMetadata,
  redirectUri: string,
  scopes: string[],
): Promise<OAuthClientRegistration> {
  const winner = await loadIntegrationOAuthClient(db, settings, as.issuer);
  if (!winner || !storedDcrClientSatisfiesPolicy(winner, as, redirectUri, scopes)) {
    throw new HTTPException(409, {
      message: "OAuth client registration changed concurrently; start again",
    });
  }
  return dcrRegistrationFromStored(winner);
}

function dcrRegistrationFromStored(stored: {
  issuer: string;
  authorizationServer: string;
  clientId: string;
  clientSecret: string | null;
  tokenEndpointAuthMethod: string;
}): OAuthClientRegistration {
  return {
    method: "dcr",
    issuer: stored.issuer,
    authorizationServer: stored.authorizationServer,
    clientId: stored.clientId,
    ...(stored.clientSecret ? { clientSecret: stored.clientSecret } : {}),
    tokenEndpointAuthMethod: tokenAuthMethod(
      stored.tokenEndpointAuthMethod,
      Boolean(stored.clientSecret),
    ),
  };
}

function operatorClientForAs(
  settings: Settings,
  as: AuthorizationServerMetadata,
): OAuthClientRegistration | null {
  const entry = operatorClientEntryFor(settings, as);
  if (!entry) {
    return null;
  }
  return {
    method: "operator",
    issuer: as.issuer,
    authorizationServer: as.authorizationServer,
    clientId: entry.clientId,
    ...(entry.clientSecret ? { clientSecret: entry.clientSecret } : {}),
    tokenEndpointAuthMethod: tokenAuthMethod(
      entry.tokenEndpointAuthMethod,
      Boolean(entry.clientSecret),
    ),
    operatorKey: entry.key,
    ...(entry.sendResourceParameter === false ? { sendResourceParameter: false } : {}),
  };
}

/**
 * Whether a sign-in sends the RFC 8707 `resource` parameter (and records it
 * for refresh): only for a discovered protected resource, when the provider
 * profile sends it, and when an operator-configured client has not turned it
 * off. Microsoft identity platform v2, for example, rejects or mishandles
 * `resource` next to `api://.../.default`-style scopes. Exported for tests.
 */
export function mcpResourceParameterSupported(
  discoveryMode: OAuthDiscoveryMode,
  profile: Pick<OAuthProviderProfile, "sendResourceParameter">,
  client: Pick<OAuthClientRegistration, "method" | "sendResourceParameter">,
): boolean {
  return (
    discoveryMode === "rfc9728_protected_resource" &&
    profile.sendResourceParameter &&
    !(client.method === "operator" && client.sendResourceParameter === false)
  );
}

/**
 * The client pre-registered for an authorization server. Deployment-managed
 * clients match by origin; their providers' profiles pin the issuer and OAuth
 * endpoint origins and every other flow refuses those identities. Operator
 * clients have no such pins, so they match only the authorization server whose
 * metadata was actually fetched, and the issuer only when it names that same
 * server: a metadata `issuer` is otherwise just a claim made by the server that
 * also chooses the token endpoint the client secret is sent to.
 */
function operatorClientEntryFor(
  settings: Settings,
  as: { issuer: string; authorizationServer: string },
): (IntegrationOAuthClientConfig & { key: string }) | null {
  const candidateOrigins = [as.issuer, as.authorizationServer].flatMap((candidate) => {
    try {
      return [new URL(candidate).origin];
    } catch {
      return [];
    }
  });
  for (const entry of DEPLOYMENT_MANAGED_CLIENTS) {
    if (!candidateOrigins.some((origin) => entry.issuerOrigins.includes(origin))) {
      continue;
    }
    const resolved = entry.resolve(settings);
    if (resolved) {
      return { ...resolved, key: entry.key };
    }
  }
  const configured = findIntegrationsOauthClientEntry(
    parseIntegrationsOauthClientsJson(settings.integrationsOauthClientsJson),
    normalizedIssuerKey(as.issuer) === normalizedIssuerKey(as.authorizationServer)
      ? [as.issuer, as.authorizationServer]
      : [as.authorizationServer],
  );
  return configured
    ? { ...configured.entry, key: integrationsOperatorOAuthClientKey(configured.key) }
    : null;
}

/** Secret-free readiness for the exact registered client used by Gmail setup. */
export function gmailOAuthClientConfigured(settings: Settings): boolean {
  if (!settings.googleConnectorSetupEnabled) return false;
  const entry = operatorClientEntryFor(settings, {
    issuer: "https://accounts.google.com",
    authorizationServer: "https://accounts.google.com",
  });
  return Boolean(
    entry &&
    isConfidentialOAuthClient({
      ...entry,
      tokenEndpointAuthMethod: tokenAuthMethod(
        entry.tokenEndpointAuthMethod,
        Boolean(entry.clientSecret),
      ),
    }),
  );
}

/** Drive also requires preview readiness; sharing an issuer client is not verification. */
export function googleDriveOAuthClientConfigured(settings: Settings): boolean {
  return settings.googleDriveMcpEnabled && gmailOAuthClientConfigured(settings);
}

/** Calendar shares the Google client once the deployment has added the Calendar scopes to it. */
export function googleCalendarOAuthClientConfigured(settings: Settings): boolean {
  return settings.googleCalendarEnabled && gmailOAuthClientConfigured(settings);
}

export function isConfidentialOAuthClient(client: {
  clientId: string;
  clientSecret?: string | undefined;
  tokenEndpointAuthMethod: string;
}): boolean {
  return Boolean(
    client.clientId.trim() &&
    client.clientSecret?.trim() &&
    ["client_secret_post", "client_secret_basic"].includes(client.tokenEndpointAuthMethod),
  );
}

/** Text a provider uses to say it does not know a client_id. */
const UNKNOWN_CLIENT_TEXT =
  /\b(?:invalid_client|unknown_client(?:_id)?|unrecognized_client(?:_id)?)\b|\b(?:unknown|unrecognized|unrecognised|unregistered|invalid)\s+client(?:[\s_]?id)?\b|\bclient(?:[\s_]?id)?\s+(?:is\s+)?(?:unknown|unrecognized|unrecognised|not\s+found|not\s+registered|does\s+not\s+exist)\b|\bno\s+such\s+client\b/iu;

const AUTHORIZE_PROBE_TIMEOUT_MS = 3_000;

const AUTHORIZE_PROBE_MAX_BYTES = 16 * 1024;

/**
 * Whether the authorization server says it no longer knows a client it
 * registered for this deployment. Asks its authorize endpoint the way a
 * browser would, without following redirects or sending any credential. Only
 * an explicit "unknown client" answer counts: a 4xx whose body says so, or a
 * redirect to an error page whose URL says so. A sign-in page, a redirect to
 * the provider's consent screen, a network failure or any other answer keeps
 * the stored client, so a provider that cannot be probed is never
 * re-registered on every Connect. Exported for tests.
 */
export async function authorizationServerForgotClient(
  settings: Settings,
  input: {
    authorizationEndpoint: string;
    clientId: string;
    redirectUri: string;
    scopes: string[];
    signal: AbortSignal;
  },
): Promise<boolean> {
  // The probe gets its own short budget so a slow authorize endpoint keeps the
  // stored client instead of using up the whole Connect deadline.
  const outer = input.signal;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(AUTHORIZE_PROBE_TIMEOUT_MS)]);
  let response: Response;
  try {
    const url = new URL(
      oauthEndpointUrl(input.authorizationEndpoint, settings, "OAuth authorization endpoint"),
    );
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", input.clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    url.searchParams.set("state", randomUUID());
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("code_challenge", pkceChallenge(randomPkceVerifier()));
    if (input.scopes.length > 0) url.searchParams.set("scope", input.scopes.join(" "));
    response = await pinnedFetch(
      url.toString(),
      { method: "GET", headers: { accept: "application/json, text/html" }, signal },
      settings,
      { label: "OAuth client check", requireHttpsOutsideLocalTest: true },
    );
  } catch (error) {
    if (outer.aborted) throw error;
    return false;
  }
  if (response.status >= 300 && response.status < 400) {
    await cancelResponseBody(response);
    const location = response.headers.get("location") ?? "";
    let target: URL;
    try {
      target = new URL(location, input.authorizationEndpoint);
    } catch {
      return false;
    }
    // An error sent back to our own callback is about this request, and only
    // invalid_client there means the client itself is gone.
    if (target.origin + target.pathname === input.redirectUri) {
      return target.searchParams.get("error") === "invalid_client";
    }
    return UNKNOWN_CLIENT_TEXT.test(safeDecodeUriComponent(target.search));
  }
  if (response.status < 400 || response.status >= 500 || response.status === 429) {
    await cancelResponseBody(response);
    return false;
  }
  const body = await readResponseTextBounded(
    response,
    AUTHORIZE_PROBE_MAX_BYTES,
    "OAuth client check response",
    { signal },
  ).catch((error: unknown) => {
    if (outer.aborted) throw error;
    return "";
  });
  return UNKNOWN_CLIENT_TEXT.test(body);
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value.replaceAll("+", " "));
  } catch {
    return value;
  }
}

async function dynamicClientRegistration(
  settings: Settings,
  as: AuthorizationServerMetadata,
  redirectUri: string,
  scopes: string[],
  signal: AbortSignal,
): Promise<OAuthClientRegistration> {
  if (!as.registrationEndpoint) {
    throw new HTTPException(422, {
      message: "authorization server does not support dynamic client registration",
    });
  }
  const response = await fetchOAuth(as.registrationEndpoint, settings, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "Opengeni",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    }),
    signal,
  });
  if (!response.ok) {
    const providerError = await readOAuthProviderError(
      response,
      "OAuth dynamic registration error response",
      signal,
    );
    const host = new URL(as.issuer).host;
    const said = providerError
      ? ` ${host} said: ${providerError.error}${providerError.description ? ` (${providerError.description.replace(/[.!?]$/u, "")})` : ""}.`
      : "";
    const known = oauthProviderRefusal(providerError?.error);
    if (response.status === 429 || response.status >= 500 || known === "provider_unavailable") {
      throw new OAuthProviderRefusalError(
        `${host} could not register this app (HTTP ${response.status}). Try again later.${said}`,
        providerError,
        "provider_unavailable",
        response.status === 429 ? 429 : 502,
      );
    }
    // 401/403: the provider admits only clients it has approved (Dropbox, for
    // one), unless its code says something more specific.
    const refusal =
      known ??
      (response.status === 401 || response.status === 403 ? "app_registration_required" : null);
    throw new OAuthProviderRefusalError(
      refusal === "app_not_allowed"
        ? // An allow-list of redirect URIs (SuperOffice, for one): only the
          // provider can add this deployment's callback.
          `${host} only accepts sign-ins from apps it has approved. Ask ${host} to allow this app's sign-in address.${said}`
        : refusal === "app_registration_required"
          ? // Retrying cannot help; the deployment needs a client registered with it.
            `${host} doesn't let apps register themselves for sign-in. This deployment needs an OAuth client registered with ${host} before you can connect.${said}`
          : `dynamic client registration failed with HTTP ${response.status}.${said}`,
      providerError,
      refusal,
    );
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth dynamic registration response",
    { signal },
  );
  const clientId = stringValue(payload.client_id);
  if (!clientId) {
    throw new HTTPException(422, {
      message: "dynamic client registration response did not include client_id",
    });
  }
  const clientSecret = stringValue(payload.client_secret);
  return {
    method: "dcr",
    issuer: as.issuer,
    authorizationServer: as.authorizationServer,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    tokenEndpointAuthMethod: tokenAuthMethod(
      stringValue(payload.token_endpoint_auth_method),
      Boolean(clientSecret),
    ),
  };
}

export async function clientForState(
  db: Database,
  settings: Settings,
  state: OAuthStatePayload,
): Promise<OAuthClientRegistration> {
  if (state.clientRegistrationMethod === "cimd") {
    return {
      method: "cimd",
      issuer: state.issuer,
      authorizationServer: state.authorizationServer,
      clientId: state.clientId,
      tokenEndpointAuthMethod: "none",
    };
  }
  if (state.clientRegistrationMethod === "manual") {
    const key = requireEnvironmentEncryption(settings);
    return {
      method: "manual",
      issuer: state.issuer,
      authorizationServer: state.authorizationServer,
      clientId: state.clientId,
      ...(state.encryptedClientSecret
        ? {
            clientSecret: decryptEnvironmentValue(key, state.encryptedClientSecret),
          }
        : {}),
      tokenEndpointAuthMethod: state.tokenEndpointAuthMethod,
    };
  }
  if (state.clientRegistrationMethod === "dcr") {
    const stored = await loadIntegrationOAuthClient(db, settings, state.issuer);
    if (
      !stored ||
      stored.clientId !== state.clientId ||
      stored.issuer !== state.issuer ||
      stored.authorizationServer !== state.authorizationServer
    ) {
      // Another sign-in replaced the stored client, for example one that asked
      // for other permissions. The provider still knows the client this sign-in
      // started with. States from releases that did not carry its secret cannot
      // finish with it.
      if (state.tokenEndpointAuthMethod !== "none" && !state.encryptedClientSecret) {
        throw new HTTPException(400, {
          message: "OAuth client registration is no longer available",
        });
      }
      return {
        method: "dcr",
        issuer: state.issuer,
        authorizationServer: state.authorizationServer,
        clientId: state.clientId,
        ...(state.encryptedClientSecret
          ? {
              clientSecret: decryptEnvironmentValue(
                requireEnvironmentEncryption(settings),
                state.encryptedClientSecret,
              ),
            }
          : {}),
        tokenEndpointAuthMethod: state.tokenEndpointAuthMethod,
      };
    }
    return {
      method: "dcr",
      issuer: stored.issuer,
      authorizationServer: stored.authorizationServer,
      clientId: stored.clientId,
      ...(stored.clientSecret ? { clientSecret: stored.clientSecret } : {}),
      tokenEndpointAuthMethod: tokenAuthMethod(
        stored.tokenEndpointAuthMethod,
        Boolean(stored.clientSecret),
      ),
    };
  }
  // A profile that names its deployment client finishes with that same client.
  const deploymentKey = builtInOAuthProfileFor(state)?.requireDeploymentClient?.key;
  const deploymentClient = deploymentKey
    ? deploymentManagedClientFor(settings, deploymentKey)
    : null;
  const entry =
    deploymentKey && deploymentClient
      ? { ...deploymentClient, key: deploymentKey }
      : operatorClientEntryFor(settings, state);
  if (!entry || entry.clientId !== state.clientId) {
    throw new HTTPException(400, {
      message: "operator OAuth client credentials are no longer available",
    });
  }
  return {
    method: "operator",
    issuer: state.issuer,
    authorizationServer: state.authorizationServer,
    clientId: entry.clientId,
    ...(entry.clientSecret ? { clientSecret: entry.clientSecret } : {}),
    tokenEndpointAuthMethod: tokenAuthMethod(
      entry.tokenEndpointAuthMethod,
      Boolean(entry.clientSecret),
    ),
    operatorKey: entry.key,
  };
}

export function tokenAuthMethod(
  raw: string | undefined,
  hasSecret: boolean,
): OAuthClientRegistration["tokenEndpointAuthMethod"] {
  if (raw === "client_secret_post" || raw === "client_secret_basic") {
    return raw;
  }
  return hasSecret ? "client_secret_post" : "none";
}
