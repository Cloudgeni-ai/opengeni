import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";

import { CORE_INTEGRATION_DEFINITIONS } from "@opengeni/capabilities";
import type { Settings } from "@opengeni/config";
import {
  CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
  CustomApiOAuthApp,
  OAuthStartResponse,
  assertOrganizationIntegrationAllowed,
  oauthSignInToFinishPath,
  type ConnectionOwnership,
  type CustomApiOAuthStartRequest,
  type SaveCustomApiOAuthAppRequest,
} from "@opengeni/contracts";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import {
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  connectionAccountIdentityKey,
  consumeIntegrationOAuthStateNonce,
  createConnection,
  CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
  customApiAppConnectionOAuthClient,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  formEncodedBasicAuthorization,
  effectiveConnectionOAuthClient,
  getConnectionMetadata,
  getCustomApiOAuthApp,
  isConnectionAccountIdentityConflict,
  listConnectionsMetadata,
  loadConnectionCredentialForBroker,
  lockCustomApiOAuthAppForSignIn,
  sameCustomApiAppClient,
  updateConnection,
  type Database,
  type SaveCustomApiOAuthAppInput,
  type StoredCustomApiOAuthApp,
} from "@opengeni/db";
import { readOrganizationIntegrationPolicyForServing } from "@opengeni/db/organization-integration-policy";
import { createSignedState, readSignedState } from "@opengeni/github";
import {
  DestinationPolicyError,
  OAUTH_MAX_RESPONSE_BYTES,
  isLocalTestEnvironment,
  isNonPublicAddress,
  pinnedFetch,
  privateNetworkTargetAllowed,
  readResponseJsonBounded,
  validateHttpUrl,
  type FetchLike,
} from "@opengeni/network";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";

import {
  assertConnectionOwnershipAllowedForPrincipal,
  connectOwnerStateFields,
  personalOwnerStateAccepted,
  personalOwnerVerifiedInState,
} from "../connection-ownership";
import {
  oauthCallbackBrowserAccepted,
  oauthCallbackNeedsSignIn,
  oauthStateBrowserBinding,
  type OAuthCallbackBrowser,
  type OAuthStateBrowserBinding,
} from "./oauth-browser-binding";
import { integrationBaseUrl, workspaceIntegrationsPath } from "./oauth-client/state";
import { oauthStateTtlMs, requireIntegrationsStateSecret } from "./oauth-state-reference";
import { referenceOAuthState, resolveOAuthStateReference } from "./oauth-state-reference";

/**
 * Custom API sign-in (docs/capabilities.md, "Custom API sign-in").
 *
 * A workspace administrator gives a custom API's provider domain its own
 * OAuth 2.0 authorization-code app (`custom_api_oauth_apps`). A member then
 * signs in to that API with their own account: this module starts a PKCE
 * authorization request and finishes it on the shared provider callback,
 * saving an ordinary oauth2 Connection for the API's provider domain. The
 * Connection is personal or workspace-owned by the member's explicit choice
 * and follows every ownership rule the curated provider flow does: the start
 * signs the owner through `connectOwnerStateFields`, and the cookie-less
 * callback re-checks that owner through `requireConnectOwnerAuthority` before
 * any credential is written.
 *
 * The Connection is bound to the app (`oauth_client` source
 * `custom_api_app`, with the app's generation) and stores no client secret:
 * every refresh reads the app's current secret, so rotating it needs no new
 * sign-in, and removing the app (even if it is set up again, with the same
 * client or not) or replacing its client ID or token endpoint makes every
 * refresh fail closed until the member signs in again.
 */

/** The callback the authorization server returns to (shared with curated provider OAuth). */
export const CUSTOM_API_OAUTH_CALLBACK_PATH = "/v1/integrations/provider-oauth/callback";
const CUSTOM_API_OAUTH_STATE_KIND = "custom_api_oauth";
const CUSTOM_API_OAUTH_TIMEOUT_MS = 15_000;
/** Custom APIs are custom OpenAPI or GraphQL Integrations under organization policy. */
const CUSTOM_API_POLICY_KEYS = ["custom:openapi", "custom:graphql"] as const;
/**
 * Provider domains reviewed connectors own. A custom app for one of them would
 * save a second, unreviewed kind of Connection beside the reviewed one.
 */
const RESERVED_PROVIDER_DOMAINS: ReadonlySet<string> = new Set([
  ...CORE_INTEGRATION_DEFINITIONS.map((definition) => definition.provider.domain.toLowerCase()),
  "slack.com",
  "mcp.slack.com",
  "github.com",
  "api.github.com",
  "gmailmcp.googleapis.com",
  "drivemcp.googleapis.com",
  "calendarmcp.googleapis.com",
]);
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
/** An RFC 6749 scope-token: printable ASCII without space, `"` or `\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/u;

export type CustomApiOAuthFailureReason =
  | "state_invalid"
  | "browser_mismatch"
  | "provider_denied"
  | "missing_code"
  | "client_unavailable"
  | "token_exchange_failed"
  | "account_mismatch"
  | "connection_conflict"
  | "narrower_grant"
  | "renewal_not_granted"
  | "not_authorized"
  | "provider_unavailable"
  | "persistence_failed";

class CustomApiOAuthCallbackError extends Error {
  constructor(readonly reason: CustomApiOAuthFailureReason) {
    super(reason);
    this.name = "CustomApiOAuthCallbackError";
  }
}

type CustomApiOAuthState = {
  externalContinuation?: ExternalActorContinuation;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  ownership: ConnectionOwnership;
  personalOwnerVerified: boolean;
  browserProof: OAuthStateBrowserBinding["browserProof"];
  browserBinding?: string;
  providerDomain: string;
  appVersion: number;
  appFingerprint: string;
  encryptedPkceVerifier: string;
  returnPath: string;
  connectionId?: string;
  connectionVersion?: number;
  expectedProviderPrincipalId?: string;
  nonce: string;
  iat: number;
};

/** The canonical provider domain an app is keyed by, or a 422. */
export function customApiProviderDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/\.$/u, "");
  if (!HOSTNAME.test(domain) || isIP(domain)) {
    throw new HTTPException(422, { message: "providerDomain must be the API's host name" });
  }
  if (RESERVED_PROVIDER_DOMAINS.has(domain)) {
    throw new HTTPException(422, {
      message: "This provider domain belongs to a built-in connector; use that connector instead",
    });
  }
  return domain;
}

/** The redirect URI an administrator registers with the API's authorization server. */
export function customApiOAuthRedirectUri(settings: Settings, requestUrl: string): string {
  return `${integrationBaseUrl(settings.publicBaseUrl, requestUrl)}${CUSTOM_API_OAUTH_CALLBACK_PATH}`;
}

/** The public view of a stored app: never the secret, only whether one is stored. */
export function customApiOAuthAppView(
  app: StoredCustomApiOAuthApp,
  redirectUri: string,
): CustomApiOAuthApp {
  return CustomApiOAuthApp.parse({
    providerDomain: app.providerDomain,
    authorizationUrl: app.authorizationUrl,
    tokenUrl: app.tokenUrl,
    clientId: app.clientId,
    hasClientSecret: app.clientSecretEncrypted !== null,
    tokenEndpointAuthMethod: app.tokenEndpointAuthMethod,
    scopes: [...app.scopes],
    sendResourceParameter: app.sendResourceParameter,
    resource: app.resource,
    redirectUri,
    version: app.version,
    createdAt: app.createdAt.toISOString(),
    updatedAt: app.updatedAt.toISOString(),
  });
}

/**
 * Whether this deployment may send requests to `url` from the server: https
 * (outside local and test), and no private, loopback or special-use host
 * unless the deployment allows private targets
 * (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS` or its host list). A
 * host name is checked again against its resolved addresses on every request.
 */
export function assertCustomApiServerUrl(settings: Settings, raw: string, label: string): string {
  let normalized: string;
  try {
    normalized = validateHttpUrl(raw, {
      label,
      allowLoopbackHttp: isLocalTestEnvironment(settings.environment),
    });
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof DestinationPolicyError ? error.message : `${label} URL is invalid`,
    });
  }
  const url = new URL(normalized);
  if (url.protocol !== "https:" && !isLocalTestEnvironment(settings.environment)) {
    throw new HTTPException(422, { message: `${label} must use https` });
  }
  if (!privateNetworkTargetAllowed(url, settings)) {
    const host = url.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    const literal = isIP(host) !== 0;
    const localName =
      host === "localhost" ||
      !host.includes(".") ||
      /\.(localhost|local|internal|home\.arpa)$/u.test(host);
    if ((literal && isNonPublicAddress(host)) || localName) {
      throw new HTTPException(422, {
        message: `${label} may not target a private or special-use network address on this deployment`,
      });
    }
  }
  return normalized;
}

/** A browser-facing URL: valid http(s), https outside local and test. */
function assertBrowserUrl(settings: Settings, raw: string, label: string): string {
  let normalized: string;
  try {
    normalized = validateHttpUrl(raw, {
      label,
      allowLoopbackHttp: isLocalTestEnvironment(settings.environment),
    });
  } catch (error) {
    throw new HTTPException(422, {
      message: error instanceof DestinationPolicyError ? error.message : `${label} URL is invalid`,
    });
  }
  if (!normalized.startsWith("https://") && !isLocalTestEnvironment(settings.environment)) {
    throw new HTTPException(422, { message: `${label} must use https` });
  }
  return normalized;
}

/**
 * Validate an administrator's app settings and encrypt a new secret. A
 * confidential client keeps its stored secret when the edit omits it; one
 * without any secret is refused.
 */
export function customApiOAuthAppSaveInput(
  settings: Settings,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    providerDomain: string;
    payload: SaveCustomApiOAuthAppRequest;
    existing: StoredCustomApiOAuthApp | null;
  },
): SaveCustomApiOAuthAppInput {
  const { payload, existing } = input;
  const providerDomain = customApiProviderDomain(input.providerDomain);
  const authorizationUrl = assertBrowserUrl(
    settings,
    payload.authorizationUrl,
    "Authorization URL",
  );
  const tokenUrl = assertCustomApiServerUrl(settings, payload.tokenUrl, "Token URL");
  const resource = payload.resource
    ? assertBrowserUrl(settings, payload.resource, "Resource")
    : null;
  const scopes = [...new Set(payload.scopes.map((scope) => scope.trim()))];
  if (scopes.some((scope) => !SCOPE_TOKEN.test(scope))) {
    throw new HTTPException(422, { message: "Each scope must be one scope without spaces" });
  }
  if (payload.sendResourceParameter && !resource) {
    throw new HTTPException(422, { message: "Enter the resource to send" });
  }
  let clientSecretEncrypted: string | null | undefined;
  if (payload.tokenEndpointAuthMethod === "none") {
    clientSecretEncrypted = null;
  } else if (payload.clientSecret) {
    clientSecretEncrypted = encryptEnvironmentValue(
      requireEnvironmentEncryption(settings),
      payload.clientSecret,
    );
  } else if (existing?.clientSecretEncrypted) {
    // Keep the stored secret only for the same client: a new client ID
    // needs its own secret.
    if (existing.clientId !== payload.clientId.trim()) {
      throw new HTTPException(422, { message: "Enter the client secret for the new client ID" });
    }
    clientSecretEncrypted = undefined;
  } else {
    throw new HTTPException(422, { message: "Enter the client secret" });
  }
  return {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    providerDomain,
    authorizationUrl,
    tokenUrl,
    clientId: payload.clientId.trim(),
    clientSecretEncrypted,
    tokenEndpointAuthMethod: payload.tokenEndpointAuthMethod,
    scopes,
    sendResourceParameter: payload.sendResourceParameter,
    resource,
    expectedVersion: payload.expectedVersion,
    subjectId: input.subjectId,
  };
}

/** Refuse when the organization allows neither custom OpenAPI nor GraphQL services. */
export async function requireCustomApiAllowed(
  db: Database,
  scope: { accountId: string },
): Promise<void> {
  const policy = await readOrganizationIntegrationPolicyForServing(db, {
    accountId: scope.accountId,
  });
  if (policy.mode === "unrestricted") return;
  if (CUSTOM_API_POLICY_KEYS.some((key) => policy.allowedIntegrationKeys.includes(key))) return;
  assertOrganizationIntegrationAllowed(policy, null);
}

/** Everything a sign-in depends on; a change after the start voids the state. */
function appFingerprint(app: StoredCustomApiOAuthApp): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        providerDomain: app.providerDomain,
        authorizationUrl: app.authorizationUrl,
        tokenUrl: app.tokenUrl,
        clientId: app.clientId,
        tokenEndpointAuthMethod: app.tokenEndpointAuthMethod,
        hasClientSecret: app.clientSecretEncrypted !== null,
        scopes: app.scopes,
        sendResourceParameter: app.sendResourceParameter,
        resource: app.resource,
        version: app.version,
        generation: app.generation,
      }),
    )
    .digest("hex");
}

function requireCustomApiConnection(
  connection: NonNullable<Awaited<ReturnType<typeof getConnectionMetadata>>>,
  input: { subjectId: string; providerDomain: string },
): { providerPrincipalId?: string } {
  if (
    connection.kind !== "oauth2" ||
    connection.providerDomain !== input.providerDomain ||
    (connection.subjectId !== null && connection.subjectId !== input.subjectId) ||
    connection.metadata.credentialRole !== CUSTOM_API_OAUTH_CREDENTIAL_ROLE
  ) {
    throw new HTTPException(422, {
      message: "Connection is not a sign-in to this custom API",
    });
  }
  const principal = connection.metadata.providerPrincipalId;
  return typeof principal === "string" && principal ? { providerPrincipalId: principal } : {};
}

export async function startCustomApiOAuth(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    /** False for every principal that cannot own a personal Connection; from the live principal. */
    personalOwnershipAllowed: boolean;
    browserBinding: OAuthStateBrowserBinding;
    externalContinuation?: ExternalActorContinuation;
    requestUrl: string;
    payload: CustomApiOAuthStartRequest;
  },
): Promise<OAuthStartResponse> {
  const providerDomain = customApiProviderDomain(input.payload.providerDomain);
  await requireCustomApiAllowed(deps.db, input);
  const app = await getCustomApiOAuthApp(deps.db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    providerDomain,
  });
  if (!app) {
    throw new HTTPException(404, {
      message: "No sign-in is set up for this API. Ask a workspace administrator to set one up.",
    });
  }
  const existing = input.payload.connectionId
    ? await getConnectionMetadata(
        deps.db,
        input.workspaceId,
        input.payload.connectionId,
        input.subjectId,
      )
    : null;
  if (input.payload.connectionId && !existing) {
    throw new HTTPException(404, { message: "Connection not found" });
  }
  const existingAccount = existing
    ? requireCustomApiConnection(existing, { subjectId: input.subjectId, providerDomain })
    : null;
  const existingOwnership: ConnectionOwnership | null = existing
    ? existing.subjectId === null
      ? "workspace"
      : "personal"
    : null;
  if (
    input.payload.ownership &&
    existingOwnership &&
    input.payload.ownership !== existingOwnership
  ) {
    throw new HTTPException(422, {
      message: "The selected Connection ownership does not match this sign-in",
    });
  }
  // Ownership is always explicit; a reconnect keeps the saved choice.
  const ownership = existingOwnership ?? input.payload.ownership ?? null;
  if (ownership === null) {
    throw new HTTPException(422, {
      message:
        'ownership is required: choose "workspace" to share this Connection with the workspace, ' +
        'or "personal" to connect only for yourself',
    });
  }
  assertConnectionOwnershipAllowedForPrincipal(ownership, input.personalOwnershipAllowed);
  const key = requireEnvironmentEncryption(deps.settings);
  const verifier = randomBytes(48).toString("base64url");
  const returnPath = safeReturnPath(
    input.payload.returnPath ?? workspaceIntegrationsPath(input.workspaceId),
  );
  const fullState = createSignedState(requireIntegrationsStateSecret(deps.settings), {
    kind: CUSTOM_API_OAUTH_STATE_KIND,
    // Signed record that a live principal was checked; the callback has no
    // principal of its own and enforces exactly this decision.
    ...connectOwnerStateFields(input, input.personalOwnershipAllowed),
    ownership,
    ...input.browserBinding,
    providerDomain,
    appVersion: app.version,
    appFingerprint: appFingerprint(app),
    encryptedPkceVerifier: encryptEnvironmentValue(key, verifier),
    returnPath,
    ...(input.externalContinuation
      ? {
          encryptedExternalContinuation: encryptEnvironmentValue(
            key,
            JSON.stringify(ExternalActorContinuation.parse(input.externalContinuation)),
          ),
        }
      : {}),
    ...(existing
      ? {
          connectionId: existing.id,
          connectionVersion: existing.version,
          ...(existingAccount?.providerPrincipalId
            ? { expectedProviderPrincipalId: existingAccount.providerPrincipalId }
            : {}),
        }
      : {}),
  });
  const state = await referenceOAuthState(deps.db, deps.settings, {
    flow: "custom_api",
    state: fullState,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
  });
  const authorizationUrl = new URL(app.authorizationUrl);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("client_id", app.clientId);
  authorizationUrl.searchParams.set(
    "redirect_uri",
    customApiOAuthRedirectUri(deps.settings, input.requestUrl),
  );
  authorizationUrl.searchParams.set("scope", app.scopes.join(" "));
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set(
    "code_challenge",
    createHash("sha256").update(verifier).digest("base64url"),
  );
  if (app.sendResourceParameter && app.resource) {
    authorizationUrl.searchParams.set("resource", app.resource);
  } else {
    authorizationUrl.searchParams.delete("resource");
  }
  return OAuthStartResponse.parse({
    state,
    authorizationUrl: authorizationUrl.toString(),
    expiresAt: new Date(Date.now() + oauthStateTtlMs).toISOString(),
  });
}

/** Whether `raw` is (a reference to) this flow's signed state. */
export function isCustomApiOAuthState(raw: string | undefined, settings: Settings): boolean {
  if (!raw) return false;
  const secret = settings.integrationsStateSecret?.trim();
  if (!secret) return false;
  const payload = readSignedState(raw, secret) as Record<string, unknown> | null;
  return (
    payload?.kind === CUSTOM_API_OAUTH_STATE_KIND || payload?.kind === "custom_api_oauth_reference"
  );
}

export async function completeCustomApiOAuth(
  deps: ApiRouteDeps,
  input: {
    code?: string | undefined;
    state?: string | undefined;
    error?: string | undefined;
    browser?: OAuthCallbackBrowser | undefined;
    requestUrl: string;
  },
): Promise<{ redirectTo: string }> {
  const apiBaseUrl = integrationBaseUrl(deps.settings.publicBaseUrl, input.requestUrl);
  const returnBaseUrl = deps.settings.webBaseUrl?.replace(/\/+$/u, "") ?? apiBaseUrl;
  let state: CustomApiOAuthState | null = null;
  try {
    const fullState = await resolveOAuthStateReference(deps.db, deps.settings, input.state);
    state = readCustomApiOAuthState(fullState, deps.settings);
    // Before the nonce is consumed: a consent finished in someone else's
    // browser leaves the starter's state usable (CASA 3.2.2).
    if (!oauthCallbackBrowserAccepted(state, input.browser)) {
      if (input.code && !input.error && oauthCallbackNeedsSignIn(state, input.browser))
        return { redirectTo: `${returnBaseUrl}${oauthSignInToFinishPath(input.requestUrl)}` };
      throw new CustomApiOAuthCallbackError("browser_mismatch");
    }
    // A personal Connection needs the signed start-time verification.
    if (!personalOwnerStateAccepted(state)) {
      throw new CustomApiOAuthCallbackError("not_authorized");
    }
    await requireOwner(deps.db, state);
    const consumed = await consumeIntegrationOAuthStateNonce(deps.db, {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      subjectId: state.subjectId,
      nonce: state.nonce,
      expiresAt: new Date(state.iat * 1000 + oauthStateTtlMs),
      now: new Date(),
    });
    if (!consumed) throw new CustomApiOAuthCallbackError("state_invalid");
    if (input.error) throw new CustomApiOAuthCallbackError("provider_denied");
    if (!input.code) throw new CustomApiOAuthCallbackError("missing_code");

    await requireCustomApiAllowed(deps.db, state);
    const app = await getCustomApiOAuthApp(deps.db, {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      providerDomain: state.providerDomain,
    });
    // The administrator removed or changed the app while the person signed in.
    if (!app || app.version !== state.appVersion || appFingerprint(app) !== state.appFingerprint) {
      throw new CustomApiOAuthCallbackError("client_unavailable");
    }
    const key = requireEnvironmentEncryption(deps.settings);
    const clientSecret = app.clientSecretEncrypted
      ? decryptEnvironmentValue(key, app.clientSecretEncrypted)
      : undefined;
    const verifier = decryptEnvironmentValue(key, state.encryptedPkceVerifier);
    const token = await exchangeCode(deps, app, clientSecret, {
      code: input.code,
      verifier,
      redirectUri: `${apiBaseUrl}${CUSTOM_API_OAUTH_CALLBACK_PATH}`,
    });
    const identity = token.idToken ? idTokenIdentity(token.idToken) : null;
    if (
      state.expectedProviderPrincipalId &&
      identity?.principalId !== state.expectedProviderPrincipalId
    ) {
      throw new CustomApiOAuthCallbackError("account_mismatch");
    }
    // A reconnect names its Connection. A new sign-in to an account this
    // owner already connected continues on that Connection, as a reconnect,
    // instead of adding a second one (which, from a provider that grants a
    // refresh token only on first consent, could never renew).
    const existing = state.connectionId
      ? await getConnectionMetadata(deps.db, state.workspaceId, state.connectionId, state.subjectId)
      : identity
        ? await sameAccountCustomApiConnection(deps.db, state, identity.principalId)
        : null;
    if (state.connectionId && (!existing || existing.version !== state.connectionVersion)) {
      throw new CustomApiOAuthCallbackError("connection_conflict");
    }
    if (existing) {
      try {
        requireCustomApiConnection(existing, {
          subjectId: state.subjectId,
          providerDomain: state.providerDomain,
        });
      } catch {
        throw new CustomApiOAuthCallbackError("connection_conflict");
      }
    }
    // Bound to the app, not to a copy of its secret (custom_api_app).
    const oauthClient = customApiAppConnectionOAuthClient({
      providerDomain: app.providerDomain,
      appGeneration: app.generation,
      clientId: app.clientId,
      tokenEndpoint: app.tokenUrl,
    });
    // RFC 6749 section 5.1: a response without `scope` granted what was asked.
    const grantedScopes = token.scopes.length > 0 ? token.scopes : [...app.scopes];
    // A new sign-in continues on the account's Connection only when it keeps
    // every scope that Connection holds: an install using it may need them.
    // A narrower grant leaves it untouched; an explicit reconnect may narrow it.
    if (
      existing &&
      !state.connectionId &&
      existing.grantedScopes.some((scope) => !grantedScopes.includes(scope))
    ) {
      throw new CustomApiOAuthCallbackError("narrower_grant");
    }
    // A provider may omit a new refresh token on a repeated sign-in. The
    // reconnected Connection keeps its earlier one only when that token
    // belongs to the same client (same app generation, client ID and token
    // endpoint) and the same verified account, its grant covers every scope
    // granted now (a refresh asks for them, and RFC 6749 section 6 refuses
    // more than the refresh token was granted), and it was granted for the
    // same resource indicator a refresh now sends (RFC 8707 section 2.2 lets
    // a server limit a refresh to the resources first granted). Otherwise it is saved
    // without one, and the member signs in again when the access token expires.
    let refreshToken = token.refreshToken;
    // Whether the existing Connection can renew itself with the app as it is now.
    let existingRenews = false;
    if (!refreshToken && existing) {
      const previous = await loadConnectionCredentialForBroker(deps.db, deps.settings, {
        workspaceId: state.workspaceId,
        connectionId: existing.id,
        providerDomain: state.providerDomain,
        kind: "oauth2",
        ...(existing.subjectId ? { subjectId: state.subjectId, allowSubjectOwned: true } : {}),
      });
      const stored = previous?.credential.refresh_token;
      const previousPrincipal = previous?.metadata.providerPrincipalId;
      const previousGrant = previous?.credential.refresh_scope;
      const previousScopes = new Set(
        typeof previousGrant === "string" ? customApiScopeNames(previousGrant) : [],
      );
      // The resource each grant names on refresh (none when not sent).
      const previousResource =
        previous?.credential.resource_parameter_supported === true &&
        typeof previous.credential.resource === "string"
          ? previous.credential.resource
          : null;
      const currentResource = app.sendResourceParameter && app.resource ? app.resource : null;
      // A Connection the broker stopped (`needs_reauth` after a definitive
      // `invalid_grant`, say) holds a token the provider refused: never
      // carried over, and no renewal to protect.
      existingRenews =
        existing.status === "active" &&
        !!previous &&
        typeof stored === "string" &&
        stored !== "" &&
        sameCustomApiAppClient(
          effectiveConnectionOAuthClient(deps.settings, previous),
          oauthClient,
        );
      if (
        previous &&
        typeof stored === "string" &&
        existingRenews &&
        typeof previousPrincipal === "string" &&
        previousPrincipal !== "" &&
        identity?.principalId === previousPrincipal &&
        grantedScopes.every((scope) => previousScopes.has(scope)) &&
        previousResource === currentResource
      ) {
        refreshToken = stored;
      }
    }
    // Nor does it take away the existing Connection's renewal: a grant that
    // comes without a refresh token (and cannot keep the earlier one) leaves
    // it untouched. An explicit reconnect, or a sign-in with fresh offline
    // consent, replaces it.
    if (existing && !state.connectionId && existingRenews && !refreshToken) {
      throw new CustomApiOAuthCallbackError("renewal_not_granted");
    }
    const credentialEncrypted = encryptEnvironmentValue(
      key,
      JSON.stringify(customApiCredentialBundle(app, token, refreshToken)),
    );
    // Client values are the sign-in's to store, in the credential and the
    // binding; none carries over from the existing metadata (a release from
    // before custom API sign-in lets a member edit it).
    const {
      tokenEndpoint: _tokenEndpoint,
      token_endpoint: _token_endpoint,
      clientId: _clientId,
      client_id: _client_id,
      ...carried
    } = existing?.metadata ?? {};
    const metadata = {
      ...carried,
      credentialRole: CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
      ...(identity ? { credentialLabel: identity.label } : {}),
      ...(identity
        ? {
            providerPrincipalId: identity.principalId,
            ...(identity.email ? { providerEmail: identity.email } : {}),
            ...(identity.displayName ? { providerDisplayName: identity.displayName } : {}),
          }
        : {}),
      verifiedAt: new Date().toISOString(),
    };
    const ownerSubjectId = state.ownership === "personal" ? state.subjectId : null;
    const owner = state;
    // One live Connection per owner and verified account (migration 1481);
    // an unverified account is never deduplicated on a guess.
    const accountIdentityKey = identity
      ? customApiAccountIdentityKey(state, identity.principalId)
      : null;
    const previousPrincipalId = existing?.metadata.providerPrincipalId;
    const connection = await deps.db.transaction(async (tx) => {
      const scoped = tx as unknown as Database;
      // The owner's live authority, in the transaction that writes the credential.
      await requireConnectOwnerAuthority(scoped, owner, "connections:write");
      await scoped.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`custom-api-oauth:${JSON.stringify([
          owner.accountId,
          ownerSubjectId ? null : owner.workspaceId,
          ownerSubjectId,
          owner.providerDomain,
        ])}`}, 0))`,
      );
      // The app as it is at commit, locked against an administrator's edit or
      // removal: one that landed during the token exchange voids the sign-in.
      const current = await lockCustomApiOAuthAppForSignIn(scoped, owner);
      if (
        !current ||
        current.version !== owner.appVersion ||
        appFingerprint(current) !== owner.appFingerprint
      ) {
        throw new CustomApiOAuthCallbackError("client_unavailable");
      }
      const write = existing
        ? updateConnection(scoped, {
            workspaceId: owner.workspaceId,
            connectionId: existing.id,
            visibleToSubjectId: owner.subjectId,
            expectedVersion: existing.version,
            accountIdentityKey,
            // A row saved before keys existed: its own verified account.
            ...(typeof previousPrincipalId === "string" && previousPrincipalId
              ? {
                  previousAccountIdentityKey: customApiAccountIdentityKey(
                    owner,
                    previousPrincipalId,
                  ),
                }
              : {}),
            subjectId: ownerSubjectId,
            providerDomain: owner.providerDomain,
            kind: "oauth2",
            status: "active",
            credentialEncrypted,
            oauthClient,
            grantedScopes,
            expiresAt: token.expiresAt,
            metadata,
            updatedBySubjectId: owner.subjectId,
          })
        : createConnection(scoped, {
            accountId: owner.accountId,
            workspaceId: owner.workspaceId,
            subjectId: ownerSubjectId,
            providerDomain: owner.providerDomain,
            kind: "oauth2",
            status: "active",
            credentialEncrypted,
            oauthClient,
            grantedScopes,
            expiresAt: token.expiresAt,
            metadata,
            ...(accountIdentityKey ? { accountIdentityKey } : {}),
            createdBySubjectId: owner.subjectId,
          });
      return await write.catch((error: unknown) => {
        if (isConnectionAccountIdentityConflict(error))
          throw new CustomApiOAuthCallbackError("connection_conflict");
        throw error;
      });
    });
    if (!connection) throw new CustomApiOAuthCallbackError("connection_conflict");
    return {
      redirectTo: returnUrl(returnBaseUrl, state.returnPath, "success", {
        connectionId: connection.id,
        providerDomain: connection.providerDomain,
        ownership: state.ownership,
        // No refresh token: access ends when this access token expires.
        ...(refreshToken ? {} : { renewal: "unavailable" }),
      }),
    };
  } catch (error) {
    const reason = failureReason(error);
    if (state) {
      console.warn(
        `[connect] custom API sign-in callback failed ${JSON.stringify({
          providerDomain: state.providerDomain,
          reason,
          ...(reason === "persistence_failed" && error instanceof Error
            ? { error: error.name }
            : {}),
        })}`,
      );
    }
    return {
      redirectTo: returnUrl(returnBaseUrl, state?.returnPath ?? "/integrations", "error", {
        ...(state ? { providerDomain: state.providerDomain } : {}),
        reason,
      }),
    };
  }
}

/**
 * The stored credential: the tokens, the client ID the sign-in used (which the
 * `custom_api_app` binding must match), the granted scopes, asked for again on
 * refresh, and the resource settings. Never the client secret: a refresh reads
 * the app's current one.
 *
 * Nor the token endpoint, which only the binding holds: `token_endpoint` is
 * `CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT`, not a URL. A release from before
 * `custom_api_app` (a rollback, an older worker during a rolling deploy, or a
 * self-hosted API updated before its worker) reads no binding and refreshes
 * with the connection's own client from the credential: it stops at that
 * value before any request and leaves the Connection active, instead of
 * sending the refresh token without the app's secret and moving the
 * Connection to needs-reauth on the server's invalid_client. A stored value
 * wins over metadata there, so no `tokenEndpoint` in metadata is used either.
 */
export function customApiCredentialBundle(
  app: Pick<StoredCustomApiOAuthApp, "clientId" | "scopes" | "sendResourceParameter" | "resource">,
  token: CustomApiToken,
  refreshToken: string | undefined,
): Record<string, unknown> {
  // RFC 6749 section 5.1: a response without `scope` granted what was asked.
  const grantedScope = (token.scopes.length > 0 ? token.scopes : app.scopes).join(" ");
  return {
    access_token: token.accessToken,
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    token_type: token.tokenType,
    ...(token.expiresAt ? { expires_at: token.expiresAt.toISOString() } : {}),
    scope: grantedScope,
    client_id: app.clientId,
    token_endpoint: CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
    // Ask again on refresh for exactly the scopes the server granted (Microsoft
    // Entra ID refresh tokens span resources, so a refresh names the API's
    // scope), never more than it granted (RFC 6749 section 6).
    refresh_scope: grantedScope,
    ...(app.sendResourceParameter && app.resource
      ? { resource: app.resource, resource_parameter_supported: true }
      : { resource_parameter_supported: false }),
  };
}

/** The live-account key of a custom API sign-in (see connectionAccountIdentityKey). */
function customApiAccountIdentityKey(
  owner: { workspaceId: string; providerDomain: string },
  providerPrincipalId: string,
): string {
  return connectionAccountIdentityKey([
    CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
    owner.workspaceId,
    owner.providerDomain,
    providerPrincipalId,
  ]);
}

/**
 * The owner's live custom API sign-in Connection for this verified account,
 * the newest when several exist.
 */
async function sameAccountCustomApiConnection(
  db: Database,
  owner: {
    workspaceId: string;
    subjectId: string;
    ownership: ConnectionOwnership;
    providerDomain: string;
  },
  providerPrincipalId: string,
) {
  const ownerSubjectId = owner.ownership === "personal" ? owner.subjectId : null;
  const connections = await listConnectionsMetadata(db, owner.workspaceId, owner.subjectId);
  return (
    connections.find(
      (connection) =>
        connection.subjectId === ownerSubjectId &&
        connection.providerDomain === owner.providerDomain &&
        connection.kind === "oauth2" &&
        connection.status !== "revoked" &&
        connection.metadata.credentialRole === CUSTOM_API_OAUTH_CREDENTIAL_ROLE &&
        connection.metadata.providerPrincipalId === providerPrincipalId,
    ) ?? null
  );
}

/**
 * The scope names in an OAuth `scope` value: separated by spaces only, since
 * RFC 6749 section 3.3 allows a comma inside a name.
 */
function customApiScopeNames(text: string): string[] {
  return [...new Set(text.split(/\s+/u).filter(Boolean))];
}

export type CustomApiToken = {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  tokenType: string;
  expiresAt: Date | null;
  scopes: string[];
};

async function exchangeCode(
  deps: ApiRouteDeps,
  app: StoredCustomApiOAuthApp,
  clientSecret: string | undefined,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<CustomApiToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  });
  if (app.sendResourceParameter && app.resource) body.set("resource", app.resource);
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  };
  if (clientSecret && app.tokenEndpointAuthMethod === "client_secret_basic") {
    // RFC 6749 section 2.3.1, as every refresh of this Connection sends it.
    headers.authorization = formEncodedBasicAuthorization(app.clientId, clientSecret);
  } else {
    body.set("client_id", app.clientId);
    if (clientSecret && app.tokenEndpointAuthMethod === "client_secret_post") {
      body.set("client_secret", clientSecret);
    }
  }
  let response: Response;
  try {
    response = await pinnedFetch(
      app.tokenUrl,
      {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(CUSTOM_API_OAUTH_TIMEOUT_MS),
      },
      deps.settings,
      {
        ...(deps.apiIntegrationOAuthFetch
          ? { fetchImpl: deps.apiIntegrationOAuthFetch as FetchLike }
          : {}),
        label: "Custom API OAuth token endpoint",
        requireHttpsOutsideLocalTest: true,
      },
    );
  } catch {
    // Includes a token host that resolves to a private address the
    // deployment does not allow.
    throw new CustomApiOAuthCallbackError("provider_unavailable");
  }
  if (!response.ok || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new CustomApiOAuthCallbackError("token_exchange_failed");
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "Custom API OAuth token response",
  ).catch(() => {
    throw new CustomApiOAuthCallbackError("token_exchange_failed");
  });
  const accessToken = optionalString(payload.access_token);
  if (!accessToken) throw new CustomApiOAuthCallbackError("token_exchange_failed");
  const expiresIn = Number(payload.expires_in);
  const scopeText = optionalString(payload.scope);
  return {
    accessToken,
    ...(optionalString(payload.refresh_token)
      ? { refreshToken: optionalString(payload.refresh_token)! }
      : {}),
    ...(optionalString(payload.id_token) ? { idToken: optionalString(payload.id_token)! } : {}),
    tokenType: /^bearer$/iu.test(optionalString(payload.token_type) ?? "Bearer")
      ? "Bearer"
      : optionalString(payload.token_type)!,
    expiresAt:
      Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    scopes: scopeText ? customApiScopeNames(scopeText) : [],
  };
}

/**
 * Who signed in, from an OpenID Connect ID token the token endpoint returned
 * directly to this server over TLS (OpenID Connect Core 3.1.3.7, item 6: TLS
 * server validation stands in for the signature here). Used only to label the
 * account and to keep a reconnect on the same account; it grants nothing.
 */
export function idTokenIdentity(idToken: string): {
  principalId: string;
  email: string | null;
  displayName: string | null;
  label: string;
} | null {
  const [, payload] = idToken.split(".");
  if (!payload) return null;
  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    claims = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const issuer = optionalString(claims.iss);
  // Microsoft Entra ID's `oid` is stable across applications; `sub` elsewhere.
  const subject = optionalString(claims.oid) ?? optionalString(claims.sub);
  if (!issuer || !subject) return null;
  const tenant = optionalString(claims.tid);
  const email =
    optionalString(claims.email) ??
    optionalString(claims.preferred_username) ??
    optionalString(claims.upn) ??
    null;
  const displayName = optionalString(claims.name) ?? null;
  return {
    principalId: (tenant ? `${tenant}:${subject}` : `${issuer}#${subject}`).slice(0, 512),
    email: email?.slice(0, 512) ?? null,
    displayName: displayName?.slice(0, 512) ?? null,
    label: (displayName ?? email ?? subject).slice(0, 200),
  };
}

async function requireOwner(db: Database, state: CustomApiOAuthState): Promise<void> {
  try {
    await db.transaction((tx) =>
      requireConnectOwnerAuthority(tx as unknown as Database, state, "connections:write"),
    );
  } catch (error) {
    // The person who started the sign-in no longer holds the authority to
    // finish it (left the workspace, lost the permission): refuse in words.
    if (error instanceof HTTPException && error.status < 500) {
      throw new CustomApiOAuthCallbackError("not_authorized");
    }
    throw error;
  }
}

function readCustomApiOAuthState(raw: string | undefined, settings: Settings): CustomApiOAuthState {
  if (!raw) throw new CustomApiOAuthCallbackError("state_invalid");
  const payload = readSignedState(raw, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload || payload.kind !== CUSTOM_API_OAUTH_STATE_KIND) {
    throw new CustomApiOAuthCallbackError("state_invalid");
  }
  const iat = Number(payload.iat);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(iat) || now < iat || now - iat > oauthStateTtlMs / 1000) {
    throw new CustomApiOAuthCallbackError("state_invalid");
  }
  const ownership = payload.ownership;
  if (ownership !== "workspace" && ownership !== "personal") {
    throw new CustomApiOAuthCallbackError("state_invalid");
  }
  // This flow always binds its browser; a state without a proof is not one of its own.
  const binding = oauthStateBrowserBinding(payload);
  if (!binding) throw new CustomApiOAuthCallbackError("state_invalid");
  const connectionId = optionalString(payload.connectionId);
  const connectionVersion = Number(payload.connectionVersion);
  if (connectionId && !(Number.isInteger(connectionVersion) && connectionVersion > 0)) {
    throw new CustomApiOAuthCallbackError("state_invalid");
  }
  const appVersion = Number(payload.appVersion);
  if (!Number.isInteger(appVersion) || appVersion < 1) {
    throw new CustomApiOAuthCallbackError("state_invalid");
  }
  return {
    accountId: requiredString(payload.accountId),
    workspaceId: requiredString(payload.workspaceId),
    subjectId: requiredString(payload.subjectId),
    ownership,
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    ...binding,
    ...(typeof payload.encryptedExternalContinuation === "string"
      ? {
          externalContinuation: ExternalActorContinuation.parse(
            JSON.parse(
              decryptEnvironmentValue(
                requireEnvironmentEncryption(settings),
                payload.encryptedExternalContinuation,
              ),
            ),
          ),
        }
      : {}),
    providerDomain: requiredString(payload.providerDomain),
    appVersion,
    appFingerprint: requiredString(payload.appFingerprint),
    encryptedPkceVerifier: requiredString(payload.encryptedPkceVerifier),
    returnPath: safeReturnPath(requiredString(payload.returnPath)),
    ...(connectionId ? { connectionId, connectionVersion } : {}),
    ...(optionalString(payload.expectedProviderPrincipalId)
      ? { expectedProviderPrincipalId: optionalString(payload.expectedProviderPrincipalId)! }
      : {}),
    nonce: requiredString(payload.nonce),
    iat,
  };
}

function failureReason(error: unknown): CustomApiOAuthFailureReason {
  if (error instanceof CustomApiOAuthCallbackError) return error.reason;
  if (error instanceof HTTPException) return "connection_conflict";
  return "persistence_failed";
}

function returnUrl(
  baseUrl: string,
  returnPath: string,
  status: "success" | "error",
  params: Record<string, string>,
): string {
  const url = new URL(safeReturnPath(returnPath), `${baseUrl.replace(/\/+$/u, "")}/`);
  url.searchParams.set("custom_api_oauth", status);
  for (const [name, value] of Object.entries(params))
    url.searchParams.set(name, value.slice(0, 512));
  return url.toString();
}

function safeReturnPath(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  const parsed = new URL(value, "https://opengeni.local");
  if (parsed.origin !== "https://opengeni.local" || parsed.pathname.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredString(value: unknown): string {
  const result = optionalString(value);
  if (!result) throw new CustomApiOAuthCallbackError("state_invalid");
  return result;
}
