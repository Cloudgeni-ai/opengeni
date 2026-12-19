import { assertGoogleConnectorSetupEnabled } from "./google-connector-availability";
import { sql } from "drizzle-orm";
import { safeReturnPath } from "./oauth-return-path";
import {
  oauthStateTtlMs,
  referenceOAuthState,
  requireIntegrationsStateSecret,
  resolveOAuthStateReference,
} from "./oauth-state-reference";
import { buildConnectionTokenResolver, transitionConnectionState } from "@opengeni/db";
import { reverifyLoginsBlockingNewAccount } from "./oauth-account-reverify";
import {
  builtInIntegrationDuplicatedByEndpoint,
  builtInIntegrationTurnedOffMessage,
  carryConnectorToolChoices,
} from "@opengeni/core";
import { OrganizationIntegrationDeniedError, oauthSignInToFinishPath } from "@opengeni/contracts";
import {
  OAUTH_BROWSER_MISMATCH_MESSAGE,
  oauthCallbackBrowserAccepted,
  oauthCallbackNeedsSignIn,
  oauthStateBrowserBinding,
  type OAuthCallbackBrowser,
  type OAuthStateBrowserBinding,
} from "./oauth-browser-binding";
import { assertOrganizationIntegrationAllowed, stableJson } from "@opengeni/contracts";
import {
  withOrganizationIntegrationAcquisition,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import {
  findIntegrationsOauthClientEntry,
  parseIntegrationsOauthClientsJson,
  type IntegrationOAuthClientConfig,
  type Settings,
} from "@opengeni/config";
import {
  OAuthStartResponse,
  type ConnectionOwnership,
  type ConnectionMetadata,
  type OAuthStartRequest,
} from "@opengeni/contracts";
import {
  integrationKeyForConnectProvider,
  legacyMcpClientError,
  listOwnConnectionMetadata,
  requireEnvironmentEncryption,
  turnOnOwnLoginHere,
  withMcpStreamableHttpClient,
  type McpStreamableHttpClient,
} from "@opengeni/core";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import type { Observability } from "@opengeni/observability";
import {
  consumeIntegrationOAuthStateNonce,
  claimConnectOperation,
  finishConnectOperation,
  getConnectAttempt,
  createConnection,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  getConnectionMetadata,
  getGlobalCatalogOAuthProfile,
  isConnectionAccountIdentityConflict,
  listConnectionsMetadata,
  loadIntegrationOAuthClient,
  integrationsOperatorOAuthClientKey,
  legacyOperatorClientSecretCopy,
  normalizeBearerScheme,
  ownConnectionOAuthClient,
  replaceIntegrationOAuthClientIfCurrent,
  storeIntegrationOAuthClient,
  updateConnection,
  withDatabaseStatementTimeout,
  type ConnectionOAuthClient,
  type Database,
} from "@opengeni/db";
import { createSignedState, inspectSignedState, readSignedState } from "@opengeni/github";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import {
  DestinationPolicyError,
  McpOAuthDiscoveryError,
  OAUTH_MAX_RESPONSE_BYTES,
  RequestDeadlineError,
  isLocalTestEnvironment,
  parseMcpOAuthChallenge,
  pinnedFetch,
  readResponseJsonBounded,
  readResponseTextBounded,
  resolveMcpOAuthDiscovery,
  validateHttpUrl,
  type McpAuthorizationServerMetadata,
  type McpOAuthChallenge,
  type McpOAuthDiscoveryMode,
  type McpOAuthMetadataFetchResult,
  type McpProtectedResourceMetadata,
} from "@opengeni/network";
import { Buffer } from "node:buffer";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import { observeOAuthStart } from "../integration-connect-metrics";
import {
  assertConnectionOwnershipAllowedForPrincipal,
  connectOwnerStateFields,
  PERSONAL_CONNECTION_PRINCIPAL_MESSAGE,
  personalOwnerStateAccepted,
  personalOwnerVerifiedInState,
} from "../connection-ownership";
import { ApiHttpError } from "../http/api-error";
import { connectSetupPermission, requireConnectOwnerAuthority } from "@opengeni/core";
import {
  DEFAULT_OAUTH_PROFILE,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
  DEPLOYMENT_MANAGED_CLIENTS,
  builtInOAuthProfileByKey,
  accountIdentityKeysFor,
  accountIdentityVerifierFor,
  accountMcpUrlGroup,
  GOOGLE_JWKS_URL,
  GOOGLE_ID_TOKEN_ISSUERS,
  GOOGLE_TOKENINFO_URL,
  googleSubjectFromClaims,
  stableAccountSubjectKeyFor,
  assertAuthorizationServerNotReserved,
  assertAuthorizationServerPins,
  builtInOAuthProfileFor,
  catalogMcpUrlKey,
  defaultOwnershipFor,
  deploymentManagedClientFor,
  oauthProfileFromCatalog,
  type AccountIdentityContext,
  type AccountIdentityVerifier,
  type OAuthProviderProfile,
  type PinnableAuthorizationServer,
} from "./oauth-profiles";
import { canonicalProviderDomain } from "./provider-domain";
import { nangoIntegrationForConnectTarget, startNangoConnect } from "./nango-connect";
import { finishCapabilityAfterConnect } from "./connect-capability-finish";
import { microsoftAuthorizationNotGranted } from "./microsoft-admin-consent";
import {
  KNOWN_OAUTH_PROVIDER_ERRORS,
  microsoftAdminConsentUrl,
  oauthProviderError,
  oauthProviderRefusal,
  type OAuthProviderError,
  type OAuthProviderRefusal,
} from "@opengeni/contracts/connect";
import {
  ACCOUNT_FAILURES,
  decideOAuthAccountConnection,
  oauthAccountIdentityKey,
  oauthAccountFailureMessage,
  type AccountFailure,
} from "./oauth-account-identity";
import { errorMessage, isRecord } from "@opengeni/contracts/values";

export { oauthStateTtlMs, requireIntegrationsStateSecret };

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
export {
  OFFICIAL_GMAIL_MCP_SCOPES,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_SLACK_MCP_URL,
} from "./oauth-profiles";
export { OAUTH_MAX_RESPONSE_BYTES } from "@opengeni/network";

type OAuthClientDeps = {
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

type WwwAuthenticateChallenge = McpOAuthChallenge;
type ProtectedResourceMetadata = McpProtectedResourceMetadata;
type AuthorizationServerMetadata = McpAuthorizationServerMetadata;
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

type OAuthStatePayload = {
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
  nonce: string;
  iat: number;
};

type TokenResponse = {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: Date | null;
  scopeText?: string;
  raw: Record<string, unknown>;
};

type OAuthCallbackStage =
  | "state_verify"
  | "client_lookup"
  | "token_exchange"
  | "tools_list"
  | "reverify"
  | "persist";

export const OAUTH_START_DEADLINE_MS = 15_000;
export const OAUTH_CALLBACK_DEADLINE_MS = 30_000;
const OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS = 5_000;

export type OAuthStartStage =
  | "connection_lookup"
  | "mcp_challenge"
  | "protected_resource_metadata"
  | "authorization_server_metadata"
  | "client_registration"
  | "state_persist";

class OAuthStartStageError extends Error {
  constructor(
    readonly stage: OAuthStartStage,
    readonly reason: string,
    readonly cause: unknown,
  ) {
    super(errorMessage(cause));
    this.name = "OAuthStartStageError";
  }
}

class OAuthMetadataUpstreamError extends Error {
  constructor(readonly upstreamStatus: number) {
    super(`OAuth metadata endpoint returned HTTP ${upstreamStatus}`);
    this.name = "OAuthMetadataUpstreamError";
  }
}

/**
 * The provider refused a setup request with an OAuth error. Carries the
 * provider's bounded `error` and `error_description` and their plain meaning,
 * so the connect dialog can say why instead of a generic failure.
 */
export class OAuthProviderRefusalError extends HTTPException {
  constructor(
    message: string,
    readonly providerError: OAuthProviderError | null,
    readonly refusal: OAuthProviderRefusal | null,
    // 422 for a refusal; 502 or 429 when the provider failed or is busy, so
    // the error says a retry may help.
    status: 422 | 429 | 502 = 422,
  ) {
    super(status, { message });
    this.name = "OAuthProviderRefusalError";
  }
}

class OAuthStartDeadline {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(timeoutMs: number) {
    this.signal = this.controller.signal;
    this.timer = setTimeout(() => this.controller.abort(), timeoutMs);
    this.timer.unref?.();
  }

  async run<T>(stage: OAuthStartStage, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.signal.aborted) {
      throw new OAuthStartStageError(stage, "timeout", new RequestDeadlineError(stage));
    }
    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(new OAuthStartStageError(stage, "timeout", new RequestDeadlineError(stage)));
      this.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => this.signal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([operation(this.signal), aborted]);
    } catch (error) {
      if (error instanceof OAuthStartStageError) throw error;
      if (this.signal.aborted || error instanceof RequestDeadlineError) {
        throw new OAuthStartStageError(stage, "timeout", error);
      }
      throw new OAuthStartStageError(stage, oauthStartFailureReason(error), error);
    } finally {
      removeAbortListener();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

class OAuthCallbackStageError extends Error {
  constructor(
    readonly stage: OAuthCallbackStage,
    readonly reason: string,
    readonly cause: unknown,
  ) {
    super(errorMessage(cause));
    this.name = "OAuthCallbackStageError";
  }
}

class OAuthCallbackDeadline {
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly expiresAt: number;

  constructor(timeoutMs: number) {
    this.signal = this.controller.signal;
    this.expiresAt = Date.now() + timeoutMs;
    this.timer = setTimeout(() => this.controller.abort(), timeoutMs);
    this.timer.unref?.();
  }

  remainingMs(): number {
    return Math.max(1, this.expiresAt - Date.now());
  }

  async run<T>(
    stage: OAuthCallbackStage,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.signal.aborted) {
      throw new OAuthCallbackStageError(stage, "timeout", new RequestDeadlineError(stage));
    }
    let removeAbortListener = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(new OAuthCallbackStageError(stage, "timeout", new RequestDeadlineError(stage)));
      this.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => this.signal.removeEventListener("abort", onAbort);
    });
    try {
      return await Promise.race([operation(this.signal), aborted]);
    } catch (error) {
      if (error instanceof OAuthCallbackStageError) throw error;
      if (
        this.signal.aborted ||
        error instanceof RequestDeadlineError ||
        isDatabaseStatementTimeout(error)
      ) {
        throw new OAuthCallbackStageError(stage, "timeout", error);
      }
      throw new OAuthCallbackStageError(stage, oauthCallbackFailureReason(stage, error), error);
    } finally {
      removeAbortListener();
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

/** Policy is the outermost lock. Receipt replay still runs normal authorization,
 * but the DB calls authorizeAcquisition only for uncommitted progress. Provider
 * requests must happen after this transaction, never inside either wrapper. */
export async function claimOAuthAcquisition(
  db: Database,
  scope: Parameters<typeof claimConnectOperation>[1],
  input: Parameters<typeof claimConnectOperation>[2],
  integrationKey: string | null,
  acquiring = true,
) {
  if (!acquiring) return claimConnectOperation(db, scope, input);
  return withOrganizationIntegrationPolicyFence(db, scope, (tx, policy) =>
    claimConnectOperation(tx, scope, {
      ...input,
      authorizeAcquisition: async (locked, attempt) => {
        assertOrganizationIntegrationAllowed(policy, integrationKey);
        await input.authorizeAcquisition?.(locked, attempt);
      },
    }),
  );
}

export async function finishOAuthAcquisition(
  db: Database,
  scope: Parameters<typeof finishConnectOperation>[1],
  input: Parameters<typeof finishConnectOperation>[2],
  integrationKey: string | null,
) {
  return withOrganizationIntegrationPolicyFence(db, scope, (tx, policy) =>
    finishConnectOperation(tx, scope, {
      ...input,
      authorizeAcquisition: async (locked, attempt) => {
        assertOrganizationIntegrationAllowed(policy, integrationKey);
        await input.authorizeAcquisition?.(locked, attempt);
      },
    }),
  );
}

/**
 * Refuses a custom sign-in to a built-in integration's own endpoint (Gmail's,
 * for example) while the organization turned that built-in off, with the same
 * message the capability catalog gives. Every other endpoint is unaffected.
 * Exported for tests.
 */
export async function assertDuplicatedBuiltInIntegrationAllowed(
  db: Database,
  scope: Parameters<typeof withOrganizationIntegrationAcquisition>[1],
  mcpUrl: string | null | undefined,
  integrationKey: string | null | undefined,
  acquire: typeof withOrganizationIntegrationAcquisition = withOrganizationIntegrationAcquisition,
): Promise<void> {
  const duplicated = builtInIntegrationDuplicatedByEndpoint(mcpUrl, integrationKey);
  if (!duplicated) return;
  try {
    await acquire(db, scope, [duplicated.key], async () => {});
  } catch (error) {
    if (!(error instanceof OrganizationIntegrationDeniedError)) throw error;
    throw new HTTPException(403, { message: builtInIntegrationTurnedOffMessage(duplicated.label) });
  }
}

export async function startMcpOAuth(
  deps: OAuthClientDeps,
  context: OAuthStartContext,
): Promise<OAuthStartResponse> {
  const startTarget = canonicalMcpResource(context.payload.mcpUrl ?? context.payload.resource);
  // The integration backend switch: a Nango-backed integration signs in
  // through Nango Connect on the same card (docs/nango.md).
  const nangoIntegration = await nangoIntegrationForConnectTarget(deps, startTarget);
  if (nangoIntegration) return await startNangoConnect(deps, context, nangoIntegration);
  if (
    context.integrationKey === "google-drive" &&
    (startTarget !== OFFICIAL_DRIVE_MCP_URL || context.payload.ownership !== "personal")
  ) {
    throw new HTTPException(422, {
      message: "Google Drive setup requires its exact MCP endpoint and personal ownership",
    });
  }
  assertGoogleMcpSetupEnabled(
    deps.settings,
    builtInOAuthProfileFor({ mcpUrl: startTarget }) ?? DEFAULT_OAUTH_PROFILE,
  );
  await assertDuplicatedBuiltInIntegrationAllowed(
    deps.db,
    context,
    startTarget,
    context.integrationKey,
  );
  await withOrganizationIntegrationAcquisition(
    deps.db,
    context,
    [context.integrationKey ?? "custom:mcp"],
    async () => {},
  );
  const deadline = new OAuthStartDeadline(deps.oauthStartDeadlineMs ?? OAUTH_START_DEADLINE_MS);
  try {
    const started = await startMcpOAuthWithinDeadline(deps, context, deadline);
    observeOAuthStart(deps.observability, { flow: "mcp_oauth", outcome: "success" });
    return started;
  } catch (error) {
    const staged =
      error instanceof OAuthStartStageError
        ? error
        : new OAuthStartStageError("connection_lookup", oauthStartFailureReason(error), error);
    logOAuthStartFailure(deps.observability, staged);
    observeOAuthStart(deps.observability, {
      flow: "mcp_oauth",
      outcome: "failure",
      stage: staged.stage,
      reason: staged.reason,
    });
    throw oauthStartApiError(staged);
  } finally {
    deadline.dispose();
  }
}

async function startMcpOAuthWithinDeadline(
  deps: OAuthClientDeps,
  context: OAuthStartContext,
  deadline: OAuthStartDeadline,
): Promise<OAuthStartResponse> {
  const { db, settings } = deps;
  const externalContinuation = context.externalContinuation
    ? ExternalActorContinuation.parse(context.externalContinuation)
    : undefined;
  const returnUrl =
    context.payload.returnUrl !== undefined
      ? exactExternalReturnUrl(context.payload.returnUrl)
      : undefined;
  if (
    (externalContinuation && !returnUrl) ||
    (returnUrl && !externalContinuation && !context.connectAttemptId)
  )
    throw new HTTPException(422, {
      message: "external MCP OAuth requires verified actor authority and a host returnUrl",
    });
  if (
    externalContinuation &&
    (externalContinuation.actor.accountId !== context.accountId ||
      externalContinuation.actor.effectiveSubjectId !== context.subjectId)
  )
    throw new HTTPException(403, { message: "external OAuth actor mismatch" });
  const mcpUrl = canonicalMcpResource(context.payload.mcpUrl ?? context.payload.resource);
  const urlProfile = builtInOAuthProfileFor({ mcpUrl });
  // Reconnect names its exact account. Read it first: its own provider domain,
  // not the caller's hint, decides which account is signed in to again.
  const reconnecting = Boolean(context.payload.connectionId) && context.payload.newAccount !== true;
  const reconnectRow = reconnecting
    ? await deadline.run("connection_lookup", async () =>
        getConnectionMetadata(
          db,
          context.workspaceId,
          context.payload.connectionId!,
          context.subjectId,
        ),
      )
    : null;
  const existing = mcpOAuthReconnectConnection(reconnectRow, {
    mcpUrl,
    subjectId: context.subjectId,
    requestedOwnership: context.payload.ownership,
    profileProviderDomain: urlProfile?.canonicalProviderDomain,
  });
  if (context.payload.connectionId && !existing) {
    throw new HTTPException(404, { message: "connection not found" });
  }
  // A per-customer endpoint profile names each environment by its own host.
  const providerDomain =
    urlProfile?.canonicalProviderDomain ??
    existing?.providerDomain ??
    canonicalProviderDomain(
      (urlProfile?.match.mcpUrl ? undefined : context.payload.providerDomain) ??
        new URL(mcpUrl).hostname,
    );
  const builtInProfile = urlProfile ?? builtInOAuthProfileFor({ mcpUrl, providerDomain });
  const profile =
    builtInProfile ??
    (await deadline.run("connection_lookup", async () => {
      const raw = await getGlobalCatalogOAuthProfile(
        db,
        context.workspaceId,
        catalogMcpUrlKey(mcpUrl),
      );
      return raw === null ? null : oauthProfileFromCatalog(mcpUrl, raw);
    })) ??
    DEFAULT_OAUTH_PROFILE;
  assertOAuthStartProfile(settings, context.payload, mcpUrl, profile);
  // Catalog defaults are setup preferences; an explicit ownership always wins.
  const requestedOwnership: ConnectionOwnership =
    context.payload.ownership ?? defaultOwnershipFor(profile);
  assertProfileOwnership(profile, requestedOwnership);
  const returnPath = safeReturnPath(
    context.payload.returnPath ?? workspaceIntegrationsPath(context.workspaceId),
  );
  const baseUrl = integrationBaseUrl(settings.publicBaseUrl, context.requestUrl);
  const redirectUri = `${baseUrl}/v1/integrations/oauth/callback`;
  const metadataUrl = `${baseUrl}/v1/integrations/oauth/client-metadata.json`;
  const ownership = existing
    ? ownershipForConnection(existing.subjectId, context.subjectId)
    : requestedOwnership;
  assertProfileOwnership(profile, ownership);
  // Only a managed human can own a personal Connection: personal-authority
  // execution resolves through a delegation snapshot frozen on a human's causal
  // turn, and migration 0256 can mint the `user` authority scope only for a
  // subject that holds an active organization membership. An explicit personal
  // choice is never silently downgraded to workspace ownership.
  assertConnectionOwnershipAllowedForPrincipal(ownership, context.personalOwnershipAllowed);

  const discovery = profile.providerOAuthDiscovery
    ? await discoverProviderOAuth(mcpUrl, settings, deadline, profile)
    : profile.fixedAuthorizationServer
      ? await discoverFixedAuthorizationServerOAuth(mcpUrl, settings, deadline, profile)
      : await discoverMcpOAuth(mcpUrl, settings, deadline);
  assertDiscoveredAuthorizationServer(settings, discovery.as, profile, providerDomain);
  const resource = discovery.resource;
  const verifier = randomPkceVerifier();
  // Generic OpenID Connect identity: only where nothing else identifies the
  // account and the authorization server itself advertises OpenID Connect.
  const oidc =
    profile.requestedScopes || profileIdentifiesAccounts(profile, mcpUrl)
      ? null
      : await advertisedOidc(discovery.as, settings, deadline.signal);
  // A profile's exact scope override wins outright: the reviewed connector
  // never lets a caller widen the capability contract. An incremental profile
  // adds access only when reconnecting an existing account.
  const baseScopes = chooseProfileAuthorizeScopes(profile, {
    requested: context.payload.requestedScopes,
    challenged: discovery.challenge.scope,
    supported: discovery.prm.scopesSupported,
    authorizationServerScopesSupported: stringArray(discovery.as.raw.scopes_supported),
    ...(existing ? { reconnectGrantedScopes: existing.grantedScopes } : {}),
  });
  // Asking for "openid" (and "email") lets the server name the account. An empty
  // scope request is left alone: on some servers it means every default scope.
  // A service with a stable account ID asks for "openid" so its token reports
  // that ID (see stableAccountSubjectKeyFor).
  const authorizeScopes =
    oidc && baseScopes.length
      ? uniqueStrings([...baseScopes, ...oidc.scopes])
      : stableAccountSubjectKeyFor(mcpUrl) && baseScopes.length
        ? uniqueStrings([...baseScopes, "openid"])
        : baseScopes;
  const oidcNonce = authorizeScopes.includes("openid") && oidc ? randomPkceVerifier() : undefined;
  const client = await deadline.run("client_registration", (signal) =>
    registerOAuthClient(
      db,
      settings,
      discovery.as,
      metadataUrl,
      redirectUri,
      authorizeScopes,
      context.payload.oauthClient,
      profile,
      signal,
      context,
    ),
  );
  const resourceParameterSupported = mcpResourceParameterSupported(discovery.mode, profile, client);
  if (
    profile.confidentialClientRequired &&
    (!isConfidentialOAuthClient(client) ||
      !discovery.as.tokenEndpointAuthMethodsSupported.includes(client.tokenEndpointAuthMethod))
  ) {
    throw new OAuthStartStageError(
      "client_registration",
      "configuration_missing",
      new HTTPException(503, {
        message:
          "Google connector OAuth requires a registered Google Web application client with a secret and supported token authentication",
      }),
    );
  }
  const key = requireEnvironmentEncryption(settings);
  const fullState = createSignedState(requireIntegrationsStateSecret(settings), {
    ...(context.integrationKey ? { integrationKey: context.integrationKey } : {}),
    ...(context.connectAttemptId ? { connectAttemptId: context.connectAttemptId } : {}),
    // Signed record that a live principal was checked; the callback has no
    // principal of its own and enforces exactly this decision.
    ...connectOwnerStateFields(context, context.personalOwnershipAllowed),
    ownership,
    ...context.browserBinding,
    ...(externalContinuation
      ? {
          encryptedExternalContinuation: encryptEnvironmentValue(
            requireEnvironmentEncryption(settings),
            JSON.stringify(externalContinuation),
          ),
        }
      : {}),
    ...(returnUrl ? { returnUrl } : {}),
    providerDomain,
    mcpUrl,
    resource,
    requestedScopes: profile.requestedScopes
      ? [...profile.requestedScopes]
      : uniqueStrings(context.payload.requestedScopes ?? []),
    authorizeScopes,
    ...stepUpScopesFor(context.payload.requestedScopes, existing?.grantedScopes, authorizeScopes),
    encryptedPkceVerifier: encryptEnvironmentValue(key, verifier),
    clientId: client.clientId,
    tokenEndpoint: discovery.as.tokenEndpoint,
    authorizationServer: client.authorizationServer,
    issuer: client.issuer,
    discoveryMode: discovery.mode,
    discoveryMetadataSha256: discovery.provenance.metadataSha256,
    ...(discovery.provenance.protectedResourceMetadataUrl
      ? {
          protectedResourceMetadataUrl: discovery.provenance.protectedResourceMetadataUrl,
        }
      : {}),
    authorizationServerMetadataUrl: discovery.provenance.authorizationServerMetadataUrl,
    // A fixed authorization server's access token is for the resource, not
    // the identity provider's userinfo endpoint: identity comes from the
    // signed id_token alone.
    ...(oidc?.endpoints
      ? profile.fixedAuthorizationServer
        ? oidc.endpoints.oidcJwksUri
          ? { oidcJwksUri: oidc.endpoints.oidcJwksUri }
          : {}
        : oidc.endpoints
      : {}),
    ...(oidcNonce ? { oidcNonce } : {}),
    clientRegistrationMethod: client.method,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    resourceParameterSupported,
    ...(client.method === "manual" && client.clientSecret
      ? {
          encryptedClientSecret: encryptEnvironmentValue(key, client.clientSecret),
        }
      : {}),
    returnPath,
    // Only a person's own sign-in (a browser-proven start) names a capability
    // for the callback to turn on: the callback acts with that person's grant,
    // which a narrower token or API key that started it never held.
    ...(context.payload.capabilityId &&
    context.browserBinding.browserProof !== "none" &&
    !externalContinuation &&
    !context.connectAttemptId
      ? { capabilityId: context.payload.capabilityId }
      : {}),
    ...(existing ? { connectionId: existing.id, connectionVersion: existing.version } : {}),
  });
  const expiresAt = new Date(Date.now() + oauthStateTtlMs);
  // Only a short signed reference leaves; the full state waits encrypted at rest.
  const state = await deadline.run("state_persist", async () =>
    referenceOAuthState(db, settings, {
      flow: "mcp",
      state: fullState,
      accountId: context.accountId,
      workspaceId: context.workspaceId,
      subjectId: context.subjectId,
      connectAttemptId: context.connectAttemptId,
    }),
  );
  const extraAuthorizeParams = authorizeParamsFor(profile, existing?.metadata);
  const authorizationUrl = buildAuthorizationUrl({
    endpoint: discovery.as.authorizationEndpoint,
    settings,
    clientId: client.clientId,
    redirectUri,
    state,
    resource,
    verifier,
    scopes: authorizeScopes,
    resourceParameterSupported,
    ...(extraAuthorizeParams || oidcNonce
      ? {
          extraParams: {
            ...extraAuthorizeParams,
            ...(oidcNonce ? { nonce: oidcNonce } : {}),
          },
        }
      : {}),
  });
  return OAuthStartResponse.parse({
    state,
    authorizationUrl,
    expiresAt: expiresAt.toISOString(),
  });
}

/**
 * The profile's authorize parameters. Reconnecting an account whose verified
 * email the profile names signs in exactly that account: `login_hint` with
 * the profile's reconnect prompt, so the provider does not pick another
 * account the browser is signed in to. Exported for tests.
 */
export function authorizeParamsFor(
  profile: Pick<OAuthProviderProfile, "extraAuthorizeParams" | "reconnectLoginHint">,
  reconnecting: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> | undefined {
  const hint = profile.reconnectLoginHint;
  const email = hint && reconnecting ? reconnecting[hint.metadataKey] : undefined;
  const accountId =
    hint?.accountIdKey && reconnecting ? reconnecting[hint.accountIdKey] : undefined;
  if (hint && typeof accountId === "string" && /^[\w.-]{1,255}$/u.test(accountId))
    return { ...profile.extraAuthorizeParams, prompt: hint.prompt, login_hint: accountId };
  if (!hint || typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/u.test(email)) {
    return profile.extraAuthorizeParams;
  }
  return { ...profile.extraAuthorizeParams, prompt: hint.prompt, login_hint: email };
}

function assertGoogleMcpSetupEnabled(settings: Settings, profile: OAuthProviderProfile): void {
  if (
    profile.key === "official-gmail" ||
    profile.key === "official-drive" ||
    profile.key === "official-google-calendar"
  ) {
    assertGoogleConnectorSetupEnabled(settings);
  }
  if (profile.key === "official-drive" && !settings.googleDriveMcpEnabled) {
    throw new HTTPException(503, {
      message:
        "Google Drive MCP is unavailable until this deployment has completed Google's preview and OAuth setup.",
    });
  }
  if (profile.key === "official-google-calendar" && !settings.googleCalendarEnabled) {
    throw new HTTPException(503, {
      message:
        "Google Calendar is unavailable until this deployment adds the Calendar scopes to its Google OAuth app.",
    });
  }
}

/** Start-time payload fences declared by the resolved profile. */
function assertOAuthStartProfile(
  settings: Settings,
  payload: OAuthStartRequest,
  mcpUrl: string,
  profile: OAuthProviderProfile,
): void {
  assertGoogleMcpSetupEnabled(settings, profile);
  if (profile.rejectCallerOAuthClient && payload.oauthClient) {
    throw new HTTPException(422, { message: profile.rejectCallerOAuthClient.message });
  }
  if (
    profile.requireProviderDomain &&
    payload.providerDomain &&
    canonicalProviderDomain(payload.providerDomain) !== profile.requireProviderDomain.domain
  ) {
    throw new HTTPException(422, { message: profile.requireProviderDomain.message });
  }
  if (
    profile.requireExactMcpUrl &&
    !isLocalTestEnvironment(settings.environment) &&
    mcpUrl !== profile.requireExactMcpUrl.url
  ) {
    throw new HTTPException(422, { message: profile.requireExactMcpUrl.message });
  }
  if (
    profile.requireDeploymentClient &&
    !deploymentManagedClientFor(settings, profile.requireDeploymentClient.key)
  ) {
    throw new HTTPException(503, { message: profile.requireDeploymentClient.message });
  }
}

/**
 * Post-discovery fences, in an order that preserves the historical error
 * surface: the profile's provider identity, then its authorization-server
 * origin pins, then the reserved-server guard for everything else.
 */
function assertDiscoveredAuthorizationServer(
  settings: Settings,
  as: PinnableAuthorizationServer,
  profile: OAuthProviderProfile,
  providerDomain: string,
): void {
  if (
    profile.postDiscoveryProviderDomain &&
    providerDomain !== profile.postDiscoveryProviderDomain.domain
  ) {
    throw new HTTPException(422, { message: profile.postDiscoveryProviderDomain.message });
  }
  if (
    profile.authorizationServer &&
    !(profile.authorizationServer.skipInLocalTest && isLocalTestEnvironment(settings.environment))
  ) {
    assertAuthorizationServerPins(as, profile.authorizationServer);
  }
  assertAuthorizationServerNotReserved(as, profile);
}

export async function completeMcpOAuthCallback(
  deps: OAuthClientDeps,
  input: {
    code?: string | undefined;
    state?: string | undefined;
    /** The provider's `error` parameter, for example `access_denied` on Cancel. */
    error?: string | undefined;
    /** Read only for recognized provider error codes; never echoed. */
    errorDescription?: string | undefined;
    /** What the callback request proves about its browser; see oauth-browser-binding.ts. */
    browser?: OAuthCallbackBrowser | undefined;
    requestUrl: string;
  },
): Promise<OAuthCallbackResult> {
  const deadline = new OAuthCallbackDeadline(
    deps.oauthCallbackDeadlineMs ?? OAUTH_CALLBACK_DEADLINE_MS,
  );
  try {
    return await completeMcpOAuthCallbackWithinDeadline(deps, input, deadline);
  } finally {
    deadline.dispose();
  }
}

async function completeMcpOAuthCallbackWithinDeadline(
  deps: OAuthClientDeps,
  input: {
    code?: string | undefined;
    state?: string | undefined;
    error?: string | undefined;
    errorDescription?: string | undefined;
    browser?: OAuthCallbackBrowser | undefined;
    requestUrl: string;
  },
  deadline: OAuthCallbackDeadline,
): Promise<OAuthCallbackResult> {
  const { db, settings, observability } = deps;
  let state: OAuthStatePayload | null = null;
  let integrationKey: string | null = "custom:mcp";
  let connectOperation: { attemptId: string; operationId: string; inputDigest: string } | undefined;
  // A personal sign-in started with `connections:personal` finishes with it too.
  let ownerPermission: ReturnType<typeof connectSetupPermission> = "connections:write";
  // Set once the signed state is bound to its stored attempt, and once this
  // callback holds the attempt's operation. Failures after the match settle it.
  let attemptMatched = false;
  let operationClaimed = false;
  if (!input.state) {
    const error = new OAuthCallbackStageError(
      "state_verify",
      "state_invalid",
      new Error("missing OAuth state"),
    );
    logOAuthCallbackFailure(observability, error, state);
    return {
      redirectTo: callbackReturnPath(INTEGRATIONS_FALLBACK_PATH, "error", {
        stage: error.stage,
        // A provider refusal can arrive without state; report the refusal.
        reason: oauthStateFailureReturn(settings, undefined, { providerError: input.error }).reason,
      }),
    };
  }
  try {
    state = await resolveMcpOAuthState(db, settings, input.state, deadline);
    integrationKey = state.integrationKey ?? "custom:mcp";
    // Before any attempt is claimed: a consent finished in someone else's
    // browser leaves the starter's attempt untouched (CASA 3.2.2).
    if (!oauthCallbackBrowserAccepted(state, input.browser)) {
      // Started in the app and returned to a browser signed in to no one: the
      // browser signs in and this callback runs again, as that person.
      if (input.code && !input.error && oauthCallbackNeedsSignIn(state, input.browser))
        return { redirectTo: oauthSignInToFinishPath(input.requestUrl) };
      throw new OAuthCallbackStageError(
        "state_verify",
        "browser_mismatch",
        new HTTPException(403, { message: OAUTH_BROWSER_MISMATCH_MESSAGE }),
      );
    }
    if (state.connectAttemptId) {
      const stored = await getConnectAttempt(db, state, state.connectAttemptId);
      // Dedicated Google setup shares this callback. Bind each trusted provider
      // id to its exact reviewed endpoint before claiming an operation or replay.
      const gmailAttemptMatches =
        stored.attempt.providerId === "gmail" &&
        state.mcpUrl === OFFICIAL_GMAIL_MCP_URL &&
        state.providerDomain === "gmailmcp.googleapis.com" &&
        builtInOAuthProfileFor(state)?.key === "official-gmail" &&
        personalOwnerStateAccepted(state);
      const driveAttemptMatches =
        stored.attempt.providerId === "google-drive" &&
        state.integrationKey === "google-drive" &&
        state.mcpUrl === OFFICIAL_DRIVE_MCP_URL &&
        state.providerDomain === "drivemcp.googleapis.com" &&
        builtInOAuthProfileFor(state)?.key === "official-drive" &&
        personalOwnerStateAccepted(state);
      const calendarAttemptMatches =
        stored.attempt.providerId === "google-calendar" &&
        state.integrationKey === "google-calendar" &&
        state.mcpUrl === OFFICIAL_GOOGLE_CALENDAR_MCP_URL &&
        state.providerDomain === "calendarmcp.googleapis.com" &&
        builtInOAuthProfileFor(state)?.key === "official-google-calendar" &&
        personalOwnerStateAccepted(state);
      if (
        (!["mcp-oauth", "slack-personal"].includes(stored.attempt.providerId) &&
          !gmailAttemptMatches &&
          !driveAttemptMatches &&
          !calendarAttemptMatches) ||
        stored.attempt.ownership !== state.ownership ||
        stored.returnUrl !== state.returnUrl
      )
        throw new HTTPException(403, { message: "OAuth attempt mismatch" });
      ownerPermission = connectSetupPermission(stored.attempt);
      connectOperation = {
        attemptId: state.connectAttemptId,
        operationId: `oauth:${state.nonce}`,
        inputDigest: createHash("sha256").update(input.state).digest("hex"),
      };
      attemptMatched = true;
      integrationKey = integrationKeyForConnectProvider(stored.attempt.providerId);
      const claim = await claimOAuthAcquisition(
        db,
        state,
        {
          ...connectOperation,
          expectedRevision: stored.attempt.revision,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, state!, ownerPermission, origin),
        },
        integrationKey,
        Boolean(input.code),
      );
      if (claim.status === "replayed") return { redirectTo: stored.returnUrl, exactReturn: true };
      operationClaimed = true;
    }
    // The callback enforces the signed start-time principal decision.
    // Workspace ownership requires no personal-owner claim.
    if (!personalOwnerStateAccepted(state)) {
      throw new OAuthCallbackStageError(
        "state_verify",
        "state_invalid",
        new HTTPException(422, { message: PERSONAL_CONNECTION_PRINCIPAL_MESSAGE }),
      );
    }
    if (input.error || !input.code) {
      // The provider sends `error` (for example `access_denied` when the user
      // clicks Cancel) instead of a code. Report that as a refusal, not as an
      // expired attempt, and never echo the provider's own text.
      const cancelled = input.error === "access_denied";
      // A refusal the connect dialog can explain keeps the provider's code;
      // anything else stays the generic `provider_denied`.
      const providerRefused = input.error ? oauthProviderError({ error: input.error }) : null;
      const explainedCode =
        providerRefused && !cancelled && KNOWN_OAUTH_PROVIDER_ERRORS.has(providerRefused.error)
          ? providerRefused.error
          : null;
      const microsoft = input.error
        ? microsoftAuthorizationFailure(settings, state, {
            error: input.error,
            description: input.errorDescription,
            requestUrl: input.requestUrl,
          })
        : null;
      if (connectOperation) {
        await finishConnectOperation(db, state, {
          ...connectOperation,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, state!, ownerPermission, origin),
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: microsoft?.state ?? (cancelled ? "cancelled" : "failed"),
            nextAction: { type: "none" },
            error: microsoft?.error ?? {
              code: explainedCode ?? (input.error ? "provider_denied" : "missing_code"),
              message: explainedCode
                ? `The provider refused the sign-in (${explainedCode}). Start a new connection attempt.`
                : "Authorization was not completed. Start a new connection attempt.",
              retryable: false,
            },
          }),
        });
      }
      return callbackStateResult(
        state,
        "error",
        input.error
          ? {
              stage: "authorize",
              reason:
                microsoft?.error.code === "admin_consent_required"
                  ? "admin_consent_required"
                  : cancelled
                    ? "access_denied"
                    : "provider_error",
            }
          : { stage: "state_verify", reason: "missing_code" },
      );
    }
    await assertDuplicatedBuiltInIntegrationAllowed(db, state, state.mcpUrl, integrationKey);
    await withOrganizationIntegrationAcquisition(db, state, [integrationKey], async () => {});
    const consumed = await runCallbackDatabaseStage(
      deadline,
      "state_verify",
      db,
      async (scopedDb) => {
        await requireOAuthCallbackGrant(scopedDb, state!, ownerPermission);
        return await consumeIntegrationOAuthStateNonce(scopedDb, {
          accountId: state!.accountId,
          workspaceId: state!.workspaceId,
          subjectId: state!.subjectId,
          nonce: state!.nonce,
          expiresAt: new Date(state!.iat * 1000 + oauthStateTtlMs),
          now: new Date(),
        });
      },
    );
    if (!consumed) {
      throw new HTTPException(400, {
        message: "OAuth state has already been used",
      });
    }
  } catch (error) {
    const staged =
      error instanceof OAuthCallbackStageError
        ? error
        : new OAuthCallbackStageError("state_verify", "state_invalid", error);
    logOAuthCallbackFailure(observability, staged, state);
    if (!state) {
      // The state itself could not be resolved, so it carries no return path.
      // An authentic but aged state still names its workspace and "expired".
      const failure = oauthStateFailureReturn(settings, input.state, {
        providerError: input.error,
      });
      return {
        redirectTo: callbackReturnPath(failure.returnPath, "error", {
          stage: staged.stage,
          reason: staged.reason === "state_invalid" ? failure.reason : staged.reason,
        }),
      };
    }
    if (connectOperation && attemptMatched) {
      // The attempt is known, so the card must not keep waiting on it.
      await settleFailedConnectAttempt(deps, state, connectOperation, {
        claimed: operationClaimed,
        stage: staged,
        message:
          "Authorization could not be verified. Your previous connection is unchanged. Start a new connection attempt.",
      });
    }
    return callbackStateResult(state, "error", {
      stage: staged.stage,
      reason: staged.reason,
    });
  }

  const ownerSubjectId = state.ownership === "personal" ? state.subjectId : null;
  try {
    // A gate can change while the human is at Google. Claim the validated
    // Connect operation first so this refusal has a durable terminal receipt,
    // while still stopping before client lookup or any provider request.
    try {
      assertGoogleMcpSetupEnabled(settings, builtInOAuthProfileFor(state) ?? DEFAULT_OAUTH_PROFILE);
    } catch (error) {
      throw new OAuthCallbackStageError("client_lookup", "setup_unavailable", error);
    }
    const baseUrl = integrationBaseUrl(settings.publicBaseUrl, input.requestUrl);
    const redirectUri = `${baseUrl}/v1/integrations/oauth/callback`;
    const key = requireEnvironmentEncryption(settings);
    const verifier = decryptEnvironmentValue(key, state.encryptedPkceVerifier);
    const client = await runCallbackDatabaseStage(deadline, "client_lookup", db, (scopedDb) =>
      clientForState(scopedDb, settings, state),
    );
    if (
      builtInOAuthProfileFor(state)?.confidentialClientRequired &&
      !isConfidentialOAuthClient(client)
    ) {
      throw new OAuthCallbackStageError(
        "client_lookup",
        "invalid_client",
        new Error("Google connector OAuth client is unavailable"),
      );
    }
    const token = await deadline.run("token_exchange", (signal) =>
      exchangeAuthorizationCode(settings, {
        code: input.code!,
        verifier,
        redirectUri,
        resource: state.resource,
        tokenEndpoint: state.tokenEndpoint,
        client,
        resourceParameterSupported: state.resourceParameterSupported,
        signal,
      }),
    );
    const profile = builtInOAuthProfileFor(state);
    if (profile?.freshRefreshTokenRequired && !token.refreshToken) {
      // Never splice a previous account's refresh token into a new grant.
      // Google can omit refresh_token even after another consent prompt.
      throw new OAuthCallbackStageError(
        "token_exchange",
        "offline_access_unavailable",
        new Error("Google did not grant offline access. Start a new connector connection attempt."),
      );
    }
    // "openid" is asked for only so Google names the account (see
    // stableAccountSubjectKeyFor); it is not access, so it never counts as a
    // grant: logins saved before it was asked for still cover a new sign-in.
    const scopes = grantedScopes(token.scopeText, state.authorizeScopes, profile).filter(
      (scope) => !(scope === "openid" && stableAccountSubjectKeyFor(state.mcpUrl)),
    );
    if (profile && missingRequiredScopes(profile, state.stepUpScopes ?? [], scopes).length > 0) {
      throw new OAuthCallbackStageError(
        "token_exchange",
        "insufficient_scope",
        new Error("Google did not grant the requested connector permissions."),
      );
    }
    const verification = await verifyMcpToolsListNonFatal(
      observability,
      settings,
      state,
      token,
      deadline,
      scopes,
    );
    const stableAccount: Record<string, string> = verification.providerIdentity
      ? await stableAccountIdentity(
          observability,
          settings,
          state,
          token,
          client.clientId,
          deadline,
        )
      : {};
    const credential = credentialBundle(token, state, client);
    const oauthClient = connectionOAuthClient(state, client);
    const metadata = {
      resource: state.resource,
      mcpUrl: state.mcpUrl,
      authorizationServer: state.authorizationServer,
      authorizationServerIssuer: state.issuer,
      tokenEndpoint: state.tokenEndpoint,
      clientId: client.clientId,
      clientRegistrationMethod: state.clientRegistrationMethod,
      oauthDiscovery: {
        mode: state.discoveryMode,
        resource: state.resource,
        issuer: state.issuer,
        ...(state.discoveryMetadataSha256 ? { metadataSha256: state.discoveryMetadataSha256 } : {}),
        ...(state.protectedResourceMetadataUrl
          ? { protectedResourceMetadataUrl: state.protectedResourceMetadataUrl }
          : {}),
        ...(state.authorizationServerMetadataUrl
          ? { authorizationServerMetadataUrl: state.authorizationServerMetadataUrl }
          : {}),
      },
      mcpToolsVerification: verification.metadata,
      ...(verification.identityMethod
        ? { accountIdentityMethod: verification.identityMethod }
        : {}),
      ...(verification.providerIdentity ?? {}),
      ...stableAccount,
      ...(verification.tools ? { mcpTools: verification.tools } : {}),
    };
    const credentialEncrypted = encryptEnvironmentValue(key, JSON.stringify(credential));
    // A new account is refused while an earlier login of this service was
    // never confirmed; check those logins again first, so persisting decides
    // from what they actually are.
    if (!state.connectionId && verification.providerIdentity)
      await reverifyLoginsBeforeDecision(observability, db, settings, state, deadline, {
        ownerSubjectId,
        requesterSubjectId: state.subjectId,
        providerDomain: state.providerDomain,
        mcpUrl: state.mcpUrl,
        metadata,
        grantedScopes: scopes,
        identityKeys: accountIdentityKeysFor(
          profile,
          state.mcpUrl,
          verification.identityMethod === "oidc",
        ),
        subjectKey: stableAccountSubjectKeyFor(state.mcpUrl),
      });
    // The personal login this callback saved, to turn on where it was connected.
    let persisted: ConnectionMetadata | null = null;
    const persist = async (scopedDb: Database) => {
      persisted = null;
      const connection = await persistConnection(scopedDb);
      persisted = connection ?? null;
      return connection;
    };
    // Connecting your own login again, or reconnecting it, from a shared
    // workspace turns it on there (D-54). A new login is already on where it
    // was added. Best effort: the login is saved either way, and its row in
    // this workspace can turn it on.
    const turnOnPersistedLoginHere = async () => {
      const connection = persisted as ConnectionMetadata | null;
      if (!ownerSubjectId || !connection?.authorityId) return;
      try {
        await turnOnOwnLoginHere(db, {
          accountId: state!.accountId,
          workspaceId: state!.workspaceId,
          subjectId: ownerSubjectId,
          authorityId: connection.authorityId,
        });
      } catch (error) {
        console.warn("[api] could not turn on an own login where it was connected", {
          workspaceId: state!.workspaceId,
          connectionId: connection.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // The same account connected under the other integration backend
      // keeps its tool choices. Best effort: opening its approvals carries
      // them too.
      await carryConnectorToolChoices(db, connection).catch((error: unknown) =>
        console.warn("[api] could not carry tool choices to a login", {
          connectionId: connection.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    };
    const persistConnection = async (scopedDb: Database) => {
      await requireOAuthCallbackGrant(scopedDb, state!, ownerPermission);
      // Serialize the entire owner/resource bucket, including providers with no
      // identity proof. Locking only a known identity lets unknown callbacks race it.
      // A personal account follows its owner across workspaces, so its bucket does too.
      // The one-account rule also compares the workspace's shared bucket with the
      // requester's personal one, so both are locked, always shared first.
      const resource = accountMcpUrlGroup(state.mcpUrl);
      for (const bucket of [
        [state.accountId, state.workspaceId, null, resource],
        ...(state.subjectId ? [[state.accountId, null, state.subjectId, resource]] : []),
      ]) {
        await scopedDb.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`oauth-account:${JSON.stringify(bucket)}`}, 0))`,
        );
      }
      const accounts = new Map<string, ConnectionMetadata>(
        (await listConnectionsMetadata(scopedDb, state.workspaceId, state.subjectId)).map(
          (connection) => [connection.id, connection] as const,
        ),
      );
      // Connecting a personal account again from another of the owner's
      // workspaces reuses it instead of adding a duplicate without its settings.
      // A shared connection also sees the requester's own personal accounts.
      for (const connection of await listOwnConnectionMetadata(scopedDb, {
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        subjectId: state.subjectId,
        reach: "anywhere",
        includeInactive: true,
      }))
        accounts.set(connection.id, connection);
      const identityKeys = accountIdentityKeysFor(
        profile,
        state.mcpUrl,
        verification.identityMethod === "oidc",
      );
      const subjectKey = stableAccountSubjectKeyFor(state.mcpUrl);
      const decision = decideOAuthAccountConnection({
        accounts: [...accounts.values()],
        ownerSubjectId,
        requesterSubjectId: state.subjectId,
        providerDomain: state.providerDomain,
        mcpUrl: state.mcpUrl,
        metadata,
        grantedScopes: scopes,
        identityKeys,
        subjectKey,
        requestedConnectionId: state.connectionId,
      });
      if (decision.kind === "reject") {
        throw new OAuthCallbackStageError(
          "persist",
          decision.reason,
          new Error(oauthAccountFailureMessage(decision.reason)),
        );
      }
      // A repeated Add is a successful no-op. Do not rotate credentials, reset
      // approvals or invalidate accepted work just because OAuth ran again.
      if (decision.kind === "reuse") return decision.connection;
      // The database holds one live row per owner and verified account, so a
      // concurrent or legacy duplicate is refused here too.
      const accountIdentityKey = oauthAccountIdentityKey({
        providerDomain: state.providerDomain,
        mcpUrl: state.mcpUrl,
        metadata,
        identityKeys,
        subjectKey,
      });
      // The key of the reconnected row's own verified account, for a row
      // saved before keys existed (same account: accepted work keeps it).
      const reconnected = state.connectionId ? accounts.get(state.connectionId) : undefined;
      const previousAccountIdentityKey = reconnected
        ? oauthAccountIdentityKey({
            providerDomain: reconnected.providerDomain,
            mcpUrl: state.mcpUrl,
            metadata: reconnected.metadata,
            identityKeys,
            subjectKey,
          })
        : null;
      const write = state!.connectionId
        ? updateConnection(scopedDb, {
            workspaceId: state.workspaceId,
            connectionId: state.connectionId,
            visibleToSubjectId: state.subjectId,
            expectedVersion: state.connectionVersion,
            subjectId: ownerSubjectId,
            providerDomain: state.providerDomain,
            kind: "oauth2",
            status: verification.connectionStatus ?? "active",
            credentialEncrypted,
            oauthClient,
            grantedScopes: scopes,
            expiresAt: token.expiresAt,
            metadata,
            accountIdentityKey,
            previousAccountIdentityKey,
            updatedBySubjectId: state.subjectId,
          })
        : createConnection(scopedDb, {
            accountId: state.accountId,
            workspaceId: state.workspaceId,
            subjectId: ownerSubjectId,
            providerDomain: state.providerDomain,
            kind: "oauth2",
            status: verification.connectionStatus ?? "active",
            credentialEncrypted,
            oauthClient,
            grantedScopes: scopes,
            expiresAt: token.expiresAt,
            metadata,
            accountIdentityKey,
            createdBySubjectId: state.subjectId,
          });
      return await write.catch((error: unknown) => {
        if (!isConnectionAccountIdentityConflict(error)) throw error;
        throw new OAuthCallbackStageError(
          "persist",
          "account_already_connected",
          new Error(oauthAccountFailureMessage("account_already_connected")),
        );
      });
    };
    if (connectOperation) {
      await runCallbackDatabaseStage(deadline, "persist", db, (scopedDb) =>
        finishOAuthAcquisition(
          scopedDb,
          state!,
          {
            ...connectOperation!,
            authorize: (tx, _attempt, origin) =>
              requireConnectOwnerAuthority(tx, state!, ownerPermission, origin),
            commit: async (tx, current) => {
              const connection = await persist(tx);
              if (!connection)
                throw new HTTPException(409, {
                  message: "connection changed during OAuth reconnect",
                });
              return {
                ...current,
                revision: current.revision + 1,
                state: "complete",
                completionRequirement: "connection",
                credentialsCommitted: true,
                nextAction: { type: "none" },
                account: {
                  id: connection.id,
                  version: connection.version,
                  providerId: current.providerId,
                  label: state!.providerDomain,
                  ownership: current.ownership,
                  status: connection.status === "needs_reauth" ? "auth_needed" : "connected",
                },
              };
            },
          },
          integrationKey,
        ),
      );
      await turnOnPersistedLoginHere();
      return { redirectTo: state.returnUrl!, exactReturn: true };
    }
    // A custom sign-in to a built-in's endpoint follows that built-in's policy
    // too, which may have changed while the person signed in.
    const duplicated = builtInIntegrationDuplicatedByEndpoint(state.mcpUrl, integrationKey);
    const connection = await runCallbackDatabaseStage(deadline, "persist", db, (scopedDb) =>
      withOrganizationIntegrationAcquisition(
        scopedDb,
        state!,
        [integrationKey, ...(duplicated ? [duplicated.key] : [])],
        persist,
      ),
    );
    if (!connection) {
      throw new HTTPException(409, {
        message: "connection changed during OAuth reconnect; start again",
      });
    }
    await turnOnPersistedLoginHere();
    // Turn on the capability this sign-in was for, so setup is done even if
    // no page loads after this redirect (connect-capability-finish.ts).
    const capability =
      state.capabilityId &&
      state.browserProof &&
      state.browserProof !== "none" &&
      !state.externalContinuation
        ? await finishCapabilityAfterConnect(deps, {
            owner: state,
            capabilityId: state.capabilityId,
            ownership: state.ownership,
            connection,
          })
        : null;
    // Carry the canonical providerDomain (not just the id) so the SPA can build
    // the enable connectionRef straight from the redirect, without a listConnections
    // round-trip that could fail (transient, or a grant lacking connections:read)
    // and leave the connection created but the capability un-enabled.
    return callbackStateResult(state, "success", {
      connectionId: connection.id,
      providerDomain: connection.providerDomain,
      ownership: state.ownership,
      ...(capability ? { capability } : {}),
      ...(verification.metadata.status === "failed" ? { verification: "failed" } : {}),
    });
  } catch (error) {
    const staged =
      error instanceof OAuthCallbackStageError
        ? error
        : new OAuthCallbackStageError("persist", "persist_failed", error);
    logOAuthCallbackFailure(observability, staged, state);
    if (connectOperation) {
      // The external return URL stays exact. Its caller reads the durable
      // attempt result, which must not remain in flight after a rejected grant.
      await settleFailedConnectAttempt(deps, state, connectOperation, {
        claimed: true,
        stage: staged,
        message:
          staged.reason === "setup_unavailable"
            ? "Google connector setup is currently unavailable. Your previous connection is unchanged. Try a new connection attempt after setup is enabled."
            : ACCOUNT_FAILURES.includes(staged.reason as AccountFailure)
              ? oauthAccountFailureMessage(staged.reason as AccountFailure)
              : staged.reason === "offline_access_unavailable"
                ? "Google did not grant offline access. Your previous connection is unchanged. Start a new Google connection attempt."
                : staged.reason === "insufficient_scope"
                  ? "Google did not grant all required Google connector permissions. Your previous connection is unchanged. Start a new connection attempt and approve the requested permissions."
                  : "Authorization could not be verified. Your previous connection is unchanged. Start a new connection attempt.",
      });
    }
    // A browser that did not start this flow never follows the starter's
    // external return URL; it lands on Opengeni's own integrations page.
    const errorState =
      state && staged.reason === "browser_mismatch"
        ? (({ returnUrl: _returnUrl, ...rest }) => rest)(state)
        : state;
    return callbackStateResult(errorState, "error", {
      stage: staged.stage,
      reason: staged.reason,
    });
  }
}

/**
 * Settle a known connect attempt as failed after its callback could not finish.
 *
 * This deliberately skips the owner-authority check: a failure commits no
 * credential or installation and only touches the signed state's own attempt,
 * within its actor scope. Requiring the grant here would leave the attempt in
 * flight exactly when the grant itself was the reason the callback failed.
 * When this callback did not claim the operation, it claims it first, which
 * refuses to take over another callback's in-flight operation.
 */
async function settleFailedConnectAttempt(
  deps: OAuthClientDeps,
  state: OAuthStatePayload,
  operation: { attemptId: string; operationId: string; inputDigest: string },
  input: { claimed: boolean; stage: OAuthCallbackStageError; message: string },
): Promise<void> {
  try {
    await withDatabaseStatementTimeout(
      deps.db,
      OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS,
      async (tx) => {
        if (!input.claimed) {
          const stored = await getConnectAttempt(tx, state, operation.attemptId);
          if (
            ["complete", "cancelled", "expired", "failed", "uncertain"].includes(
              stored.attempt.state,
            )
          )
            return;
          const claim = await claimConnectOperation(tx, state, {
            ...operation,
            expectedRevision: stored.attempt.revision,
          });
          if (claim.status === "replayed") return;
        }
        await finishConnectOperation(tx, state, {
          ...operation,
          commit: async (_locked, current) => ({
            ...current,
            revision: current.revision + 1,
            state: "failed",
            nextAction: { type: "none" },
            error: { code: input.stage.reason, message: input.message, retryable: true },
          }),
        });
      },
    );
  } catch (settlementError) {
    logOAuthCallbackFailure(
      deps.observability,
      new OAuthCallbackStageError(input.stage.stage, "persist_failed", settlementError),
      state,
    );
  }
}

function exactExternalReturnUrl(raw: string): string {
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

function callbackStateResult(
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

/**
 * A Microsoft Entra ID sign-in that came back without a code. Microsoft sends
 * a Cancel and its "Need admin approval" dead end the same way, so the person
 * gets the organization-wide approval link for exactly the scopes asked for.
 * Only recognized AADSTS codes are read from Microsoft's description.
 */
function microsoftAuthorizationFailure(
  settings: Settings,
  state: OAuthStatePayload,
  input: { error: string; description: string | undefined; requestUrl: string },
): ReturnType<typeof microsoftAuthorizationNotGranted> | null {
  let origin: string;
  try {
    origin = new URL(state.tokenEndpoint).origin;
  } catch {
    return null;
  }
  if (origin !== "https://login.microsoftonline.com") return null;
  const redirectUri = `${integrationBaseUrl(settings.publicBaseUrl, input.requestUrl)}/v1/integrations/oauth/callback`;
  return microsoftAuthorizationNotGranted({
    error: input.error,
    description: input.description,
    adminConsentUrl: microsoftAdminConsentUrl({
      clientId: state.clientId,
      redirectUri,
      scopes: state.authorizeScopes,
    }),
  });
}

export function integrationBaseUrl(publicBaseUrl: string | undefined, requestUrl: string): string {
  return (publicBaseUrl ?? new URL(requestUrl).origin).replace(/\/+$/, "");
}

async function requireOAuthCallbackGrant(
  db: Database,
  state: OAuthStatePayload,
  permission: ReturnType<typeof connectSetupPermission>,
): Promise<void> {
  await requireConnectOwnerAuthority(db, state, permission);
}

/** The hosted-Slack profile's origin pins, kept exported for its tests. */
export function assertSlackAuthorizationServer(as: AuthorizationServerMetadata): void {
  const pins = builtInOAuthProfileByKey("hosted-slack-mcp").authorizationServer;
  if (pins) {
    assertAuthorizationServerPins(as, pins);
  }
}

/** The official-Gmail profile's origin pins, kept exported for its tests. */
export function assertGoogleAuthorizationServer(as: AuthorizationServerMetadata): void {
  const pins = builtInOAuthProfileByKey("official-gmail").authorizationServer;
  if (pins) {
    assertAuthorizationServerPins(as, pins);
  }
}

/** Inspect without credentials, registration, or running tools. */
export async function inspectMcpAuthentication(
  resource: string,
  settings: Settings,
): Promise<{
  kind: "oauth2" | "none" | "unknown";
  message?: string;
}> {
  const deadline = new OAuthStartDeadline(12_000);
  try {
    const response = await deadline.run("mcp_challenge", (signal) =>
      fetchOAuth(resource, settings, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "auth-discovery",
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "Opengeni", version: "1.0" },
          },
        }),
        signal,
      }),
    );
    const challenge = parseMcpOAuthChallenge(response.headers.get("www-authenticate"));
    let initialized = false;
    if (response.ok) {
      initialized = await deadline.run("mcp_challenge", async () => {
        const reader = response.body?.getReader();
        if (!reader) return false;
        const decoder = new TextDecoder();
        let text = "";
        let bytes = 0;
        const sse = response.headers.get("content-type")?.includes("text/event-stream");
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) return false;
            bytes += chunk.value.byteLength;
            if (bytes > 262144) return false;
            text += decoder.decode(chunk.value, { stream: true });
            const messages = sse
              ? text
                  .split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).trim())
              : [text];
            for (const message of messages) {
              try {
                const value = JSON.parse(message);
                if (
                  value.id === "auth-discovery" &&
                  typeof value.result?.protocolVersion === "string" &&
                  value.result?.serverInfo &&
                  value.result?.capabilities
                )
                  return true;
              } catch {
                /* Wait for a complete JSON message. */
              }
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      });
    } else {
      await cancelResponseBody(response);
    }
    let metadataRead = false;
    let metadataAbsent = true;
    try {
      await resolveMcpOAuthDiscovery({
        resourceUrl: resource,
        challenge,
        fetchMetadata: async ({ kind, url }) => {
          try {
            const result = await deadline.run(
              kind === "protected_resource"
                ? "protected_resource_metadata"
                : "authorization_server_metadata",
              (signal) => fetchOAuthMetadata(url, settings, signal),
            );
            metadataRead = true;
            if (result.status !== "absent") metadataAbsent = false;
            return result;
          } catch (error) {
            metadataAbsent = false;
            throw error;
          }
        },
        validateEndpoint: (url, label) => oauthEndpointUrl(url, settings, label),
        canonicalizeResource: canonicalOAuthResource,
      });
      return { kind: "oauth2" };
    } catch (failure) {
      // Public initialization does not exclude optional or tool-level OAuth.
      // Only explicit absence of metadata permits the unauthenticated path.
      if (
        initialized &&
        !challenge.scheme &&
        !challenge.resourceMetadata &&
        metadataRead &&
        metadataAbsent
      )
        return { kind: "none" };
      return {
        kind: "unknown",
        message: mcpAuthInspectionFailureMessage(failure),
      };
    }
  } catch (failure) {
    return {
      kind: "unknown",
      message: mcpAuthInspectionFailureMessage(failure),
    };
  } finally {
    deadline.dispose();
  }
}

function mcpAuthInspectionFailureMessage(failure: unknown): string {
  if (failure instanceof OAuthStartStageError) {
    if (failure.reason === "timeout") {
      return "Checking how to sign in timed out. Try again.";
    }
    if (failure.cause instanceof OAuthMetadataUpstreamError) {
      return `The provider returned HTTP ${failure.cause.upstreamStatus} while checking how to sign in. Retry or check the provider's setup instructions.`;
    }
  }
  return "Could not determine how to sign in. Retry or check the provider's setup instructions.";
}

async function discoverMcpOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  knownChallenge?: WwwAuthenticateChallenge,
): Promise<{
  challenge: WwwAuthenticateChallenge;
  prm: ProtectedResourceMetadata;
  as: AuthorizationServerMetadata;
  mode: McpOAuthDiscoveryMode;
  resource: string;
  provenance: {
    protectedResourceMetadataUrl: string | null;
    authorizationServerMetadataUrl: string;
    metadataSha256: string;
  };
}> {
  const challenge =
    knownChallenge ??
    (await deadline.run("mcp_challenge", (signal) =>
      probeMcpChallenge(resource, settings, signal),
    ));
  try {
    const discovery = await resolveMcpOAuthDiscovery({
      resourceUrl: resource,
      challenge,
      fetchMetadata: ({ kind, url }) =>
        deadline.run(
          kind === "protected_resource"
            ? "protected_resource_metadata"
            : "authorization_server_metadata",
          (signal) => fetchOAuthMetadata(url, settings, signal),
        ),
      validateEndpoint: (rawUrl, label) => oauthEndpointUrl(rawUrl, settings, label),
      canonicalizeResource: canonicalOAuthResource,
    });
    return {
      challenge: discovery.challenge,
      prm: discovery.protectedResourceMetadata,
      as: discovery.authorizationServerMetadata,
      mode: discovery.mode,
      resource: discovery.resource,
      provenance: discovery.provenance,
    };
  } catch (error) {
    if (error instanceof OAuthStartStageError) throw error;
    if (error instanceof McpOAuthDiscoveryError) {
      throw new OAuthStartStageError(
        error.stage,
        error.classification,
        new HTTPException(422, { message: error.message }),
      );
    }
    throw error;
  }
}

/** Exact built-in API bridge discovery never contacts its historical MCP identity. */
async function discoverProviderOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  profile: OAuthProviderProfile,
) {
  const pinned = profile.providerOAuthDiscovery;
  if (!pinned || resource !== profile.requireExactMcpUrl?.url)
    throw new HTTPException(422, { message: "invalid provider OAuth resource" });
  const fetched = await deadline.run("authorization_server_metadata", (signal) =>
    fetchOAuthMetadata(pinned.metadataUrl, settings, signal),
  );
  if (fetched.status !== "present")
    throw new HTTPException(422, { message: "provider OAuth metadata is unavailable" });
  const raw = fetched.document;
  const issuer = normalizedIssuerKey(
    oauthEndpointUrl(requiredString(raw.issuer, "OAuth issuer"), settings, "OAuth issuer"),
  );
  if (issuer !== pinned.issuer)
    throw new HTTPException(422, { message: "provider OAuth issuer did not match its profile" });
  const as: AuthorizationServerMetadata = {
    issuer,
    authorizationServer: pinned.issuer,
    authorizationEndpoint: oauthEndpointUrl(
      requiredString(raw.authorization_endpoint, "OAuth authorization endpoint"),
      settings,
      "OAuth authorization endpoint",
    ),
    tokenEndpoint: oauthEndpointUrl(
      requiredString(raw.token_endpoint, "OAuth token endpoint"),
      settings,
      "OAuth token endpoint",
    ),
    clientIdMetadataDocumentSupported: false,
    tokenEndpointAuthMethodsSupported: stringArray(raw.token_endpoint_auth_methods_supported),
    codeChallengeMethodsSupported: stringArray(raw.code_challenge_methods_supported),
    raw,
    metadataUrl: fetched.url,
  };
  if (!as.codeChallengeMethodsSupported.includes("S256"))
    throw new HTTPException(422, { message: "provider OAuth requires PKCE S256" });
  return {
    challenge: { scheme: null, scope: [] } as WwwAuthenticateChallenge,
    prm: {
      resource,
      authorizationServers: [pinned.issuer],
      scopesSupported: [...(profile.requestedScopes ?? [])],
      raw: {},
      metadataUrl: "",
    } as ProtectedResourceMetadata,
    as,
    mode: "provider_oauth_metadata" as const,
    resource,
    provenance: {
      protectedResourceMetadataUrl: null,
      authorizationServerMetadataUrl: fetched.url,
      metadataSha256: createHash("sha256")
        .update(stableJson({ profile: profile.key, resource, metadataUrl: fetched.url, raw }))
        .digest("hex"),
    },
  };
}

/**
 * Discovery for a profile with one fixed authorization server serving many
 * per-customer resources (Microsoft Entra ID for Microsoft Dynamics). The
 * authorization server and the delegated scopes come only from the profile:
 * one grant serves the provider's REST API as well as its MCP server, so the
 * scopes a resource advertises for MCP alone are not used.
 */
async function discoverFixedAuthorizationServerOAuth(
  resource: string,
  settings: Settings,
  deadline: OAuthStartDeadline,
  profile: OAuthProviderProfile,
) {
  const fixed = profile.fixedAuthorizationServer;
  if (!fixed || !profile.match.mcpUrl?.(resource))
    throw new HTTPException(422, { message: "invalid provider OAuth resource" });
  const scopes = uniqueStrings([...fixed.defaultScopes(resource)]);
  const fetched = await deadline.run("authorization_server_metadata", (signal) =>
    fetchOAuthMetadata(fixed.metadataUrl, settings, signal),
  );
  if (fetched.status !== "present")
    throw new HTTPException(422, { message: "provider OAuth metadata is unavailable" });
  const raw = fetched.document;
  if (raw.issuer !== fixed.issuer)
    throw new HTTPException(422, { message: "provider OAuth issuer did not match its profile" });
  const as: AuthorizationServerMetadata = {
    issuer: fixed.issuer,
    authorizationServer: fixed.issuer,
    authorizationEndpoint: oauthEndpointUrl(
      requiredString(raw.authorization_endpoint, "OAuth authorization endpoint"),
      settings,
      "OAuth authorization endpoint",
    ),
    tokenEndpoint: oauthEndpointUrl(
      requiredString(raw.token_endpoint, "OAuth token endpoint"),
      settings,
      "OAuth token endpoint",
    ),
    clientIdMetadataDocumentSupported: false,
    tokenEndpointAuthMethodsSupported: stringArray(raw.token_endpoint_auth_methods_supported),
    codeChallengeMethodsSupported: uniqueStrings([
      ...stringArray(raw.code_challenge_methods_supported),
      "S256",
    ]),
    raw,
    metadataUrl: fetched.url,
  };
  return {
    challenge: { scheme: null, scope: [] } as WwwAuthenticateChallenge,
    prm: {
      resource,
      authorizationServers: [fixed.issuer],
      scopesSupported: scopes,
      raw: {},
      metadataUrl: "",
    } as ProtectedResourceMetadata,
    as,
    mode: "provider_oauth_metadata" as const,
    resource,
    // The profile's scopes are bound through the metadata digest; this mode
    // records only the profile's own authorization-server metadata URL.
    provenance: {
      protectedResourceMetadataUrl: null,
      authorizationServerMetadataUrl: fetched.url,
      metadataSha256: createHash("sha256")
        .update(
          stableJson({
            profile: profile.key,
            resource,
            scopes,
            metadataUrl: fetched.url,
            raw,
          }),
        )
        .digest("hex"),
    },
  };
}

async function probeMcpChallenge(
  resource: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<WwwAuthenticateChallenge> {
  const response = await fetchOAuth(resource, settings, {
    method: "GET",
    headers: { accept: "application/json" },
    signal,
  });
  try {
    if (response.status !== 401) {
      return { scheme: null, scope: [] };
    }
    return parseMcpOAuthChallenge(response.headers.get("www-authenticate"));
  } finally {
    await cancelResponseBody(response);
  }
}

async function fetchOAuthMetadata(
  url: string,
  settings: Settings,
  signal: AbortSignal,
): Promise<McpOAuthMetadataFetchResult> {
  const response = await fetchOAuth(url, settings, {
    headers: { accept: "application/json" },
    signal,
  });
  if (response.status === 404 || response.status === 410) {
    await cancelResponseBody(response);
    return { status: "absent", url, httpStatus: response.status };
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new OAuthMetadataUpstreamError(response.status);
  }
  const payload = await readResponseJsonBounded<unknown>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth metadata response",
    { signal },
  );
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OAuth metadata response was not a JSON object");
  }
  return {
    status: "present",
    url,
    document: payload as Record<string, unknown>,
  };
}

async function registerOAuthClient(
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

function isConfidentialOAuthClient(client: {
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

function normalizedIssuerKey(value: string): string {
  return value.replace(/\/+$/, "");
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

/**
 * The connection an explicit OAuth Reconnect signs in to again, or null when
 * the named row cannot be reconnected here. Only explicit Reconnect may
 * replace a credential; plain Connect and Add resolve the returned identity
 * through the atomic persistence policy instead.
 *
 * The exact row is the authority: an OAuth row for this same MCP endpoint is
 * reconnected under the provider domain it was saved with. A caller's domain
 * hint does not decide it, because the same server is named two ways (a
 * catalog entry names its vendor, sentry.io or stripe.com, while Connect
 * saves the server's host, mcp.sentry.dev or mcp.stripe.com), and either can
 * be saved on the row. Only a built-in profile that fixes the domain still
 * requires it.
 */
export function mcpOAuthReconnectConnection<
  Connection extends Pick<ConnectionMetadata, "kind" | "subjectId" | "providerDomain" | "metadata">,
>(
  connection: Connection | null,
  input: {
    mcpUrl: string;
    subjectId: string;
    requestedOwnership?: ConnectionOwnership | undefined;
    /** The domain a built-in profile fixes for this endpoint, if any. */
    profileProviderDomain?: string | undefined;
  },
): Connection | null {
  if (!connection || connection.kind !== "oauth2") return null;
  const ownership = ownershipForConnection(connection.subjectId, input.subjectId);
  if (input.requestedOwnership && input.requestedOwnership !== ownership) {
    throw new HTTPException(409, {
      message: "connection ownership cannot be changed during OAuth reconnect",
    });
  }
  if (connection.metadata.mcpUrl !== input.mcpUrl) return null;
  if (input.profileProviderDomain && connection.providerDomain !== input.profileProviderDomain)
    return null;
  return connection;
}

function ownershipForConnection(
  subjectId: string | null,
  authenticatingSubjectId: string,
): ConnectionOwnership {
  if (subjectId === null) return "workspace";
  if (subjectId === authenticatingSubjectId) return "personal";
  throw new HTTPException(404, { message: "connection not found" });
}

export function buildAuthorizationUrl(input: {
  endpoint: string;
  settings: Settings;
  clientId: string;
  redirectUri: string;
  state: string;
  resource: string;
  verifier: string;
  scopes: string[];
  resourceParameterSupported: boolean;
  /** Profile-declared extra authorize parameters, applied last. */
  extraParams?: Readonly<Record<string, string>> | undefined;
}): string {
  const endpoint = oauthEndpointUrl(input.endpoint, input.settings, "OAuth authorization endpoint");
  const url = new URL(endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  if (input.resourceParameterSupported) {
    // Suppressing RFC 8707 is a profile fact (Google's endpoints reject the
    // parameter); any provider-specific replacement parameters, such as
    // Google's offline-consent options, are that profile's
    // `extraAuthorizeParams` rather than behavior implied by the suppression.
    url.searchParams.set("resource", input.resource);
  }
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", pkceChallenge(input.verifier));
  if (input.scopes.length > 0) {
    url.searchParams.set("scope", input.scopes.join(" "));
  }
  for (const [name, value] of Object.entries(input.extraParams ?? {})) {
    // Defense in depth behind the schema/curation validation: an extra
    // parameter can never displace a security parameter the client already
    // set (state, PKCE, scope, resource, redirect_uri, ...).
    if (!url.searchParams.has(name)) {
      url.searchParams.set(name, value);
    }
  }
  return url.toString();
}

async function resolveMcpOAuthState(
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

function assertProfileOwnership(
  profile: OAuthProviderProfile | null,
  ownership: ConnectionOwnership,
): void {
  if (profile?.requiredOwnership && ownership !== profile.requiredOwnership.ownership)
    throw new HTTPException(422, { message: profile.requiredOwnership.message });
}

function connectionOwnership(value: unknown): ConnectionOwnership | undefined {
  return value === "workspace" || value === "personal" ? value : undefined;
}

async function clientForState(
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
      throw new HTTPException(400, {
        message: "OAuth client registration is no longer available",
      });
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

async function exchangeAuthorizationCode(
  settings: Settings,
  input: {
    code: string;
    verifier: string;
    redirectUri: string;
    resource: string;
    resourceParameterSupported: boolean;
    tokenEndpoint: string;
    client: OAuthClientRegistration;
    signal: AbortSignal;
  },
): Promise<TokenResponse> {
  const body = new URLSearchParams();
  body.set("grant_type", "authorization_code");
  body.set("code", input.code);
  body.set("redirect_uri", input.redirectUri);
  body.set("code_verifier", input.verifier);
  if (input.resourceParameterSupported) {
    body.set("resource", input.resource);
  }
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (input.client.clientSecret && input.client.tokenEndpointAuthMethod === "client_secret_post") {
    body.set("client_id", input.client.clientId);
    body.set("client_secret", input.client.clientSecret);
  } else if (
    input.client.clientSecret &&
    input.client.tokenEndpointAuthMethod === "client_secret_basic"
  ) {
    headers.authorization = `Basic ${Buffer.from(`${input.client.clientId}:${input.client.clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", input.client.clientId);
  }
  const response = await fetchOAuth(input.tokenEndpoint, settings, {
    method: "POST",
    headers,
    body,
    signal: input.signal,
  });
  if (!response.ok) {
    const oauthError = await oauthErrorFromResponse(response, input.signal);
    throw new OAuthCallbackStageError(
      "token_exchange",
      oauthError ?? "token_exchange_failed",
      new Error(`OAuth token endpoint returned HTTP ${response.status}`),
    );
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OAuth token response",
    { signal: input.signal },
  );
  const accessToken = stringValue(payload.access_token);
  if (!accessToken) {
    throw new Error("OAuth token response did not include access_token");
  }
  return {
    accessToken,
    tokenType: stringValue(payload.token_type) ?? "Bearer",
    expiresAt: expiresAtFromTokenResponse(payload),
    raw: payload,
    ...(stringValue(payload.refresh_token)
      ? { refreshToken: stringValue(payload.refresh_token)! }
      : {}),
    ...(stringValue(payload.scope) ? { scopeText: stringValue(payload.scope)! } : {}),
  };
}

async function runCallbackDatabaseStage<T>(
  deadline: OAuthCallbackDeadline,
  stage: "state_verify" | "client_lookup" | "reverify" | "persist",
  db: Database,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  return await deadline.run(stage, async (signal) => {
    const statementTimeoutMs = Math.min(
      OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS,
      deadline.remainingMs(),
    );
    return await withDatabaseStatementTimeout(db, statementTimeoutMs, async (scopedDb) => {
      throwIfCallbackAborted(signal, stage);
      const result = await fn(scopedDb);
      // If the application deadline won the race while Postgres was finishing,
      // throw inside this outer transaction so the write is rolled back rather
      // than committing after the browser has received a timeout redirect.
      throwIfCallbackAborted(signal, stage);
      return result;
    });
  });
}

function throwIfCallbackAborted(signal: AbortSignal, stage: OAuthCallbackStage): void {
  if (signal.aborted) {
    throw new RequestDeadlineError(stage);
  }
}

function logOAuthCallbackFailure(
  observability: Observability | undefined,
  error: OAuthCallbackStageError,
  _state: OAuthStatePayload | null,
): void {
  observability?.error("MCP OAuth callback failed", oauthPublicErrorFields(error.cause));
}

function logOAuthStartFailure(
  observability: Observability | undefined,
  error: OAuthStartStageError,
): void {
  observability?.warn("MCP OAuth setup failed", oauthPublicErrorFields(error.cause));
}

function oauthStartFailureReason(error: unknown): string {
  if (error instanceof RequestDeadlineError) return "timeout";
  if (error instanceof DestinationPolicyError) return error.reason;
  if (error instanceof OAuthMetadataUpstreamError) {
    return `upstream_http_${error.upstreamStatus}`;
  }
  if (error instanceof HTTPException) return `http_${error.status}`;
  if (error instanceof SyntaxError) return "invalid_response";
  return "request_failed";
}

function oauthCallbackFailureReason(stage: OAuthCallbackStage, error: unknown): string {
  if (error instanceof RequestDeadlineError || isDatabaseStatementTimeout(error)) return "timeout";
  switch (stage) {
    case "state_verify":
      return "state_invalid";
    case "client_lookup":
      return "client_lookup_failed";
    case "token_exchange":
      return "token_exchange_failed";
    case "tools_list":
      return "tools_list_failed";
    case "reverify":
      return "reverify_failed";
    case "persist":
      return "persist_failed";
  }
}

function isDatabaseStatementTimeout(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      candidate.code === "57014" ||
      (typeof candidate.message === "string" &&
        candidate.message.toLowerCase().includes("statement timeout"))
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function oauthStartApiError(error: OAuthStartStageError): ApiHttpError {
  const timeout = error.reason === "timeout";
  const metadataUpstream = error.cause instanceof OAuthMetadataUpstreamError ? error.cause : null;
  const providerRefusal = error.cause instanceof OAuthProviderRefusalError ? error.cause : null;
  const status = timeout
    ? 408
    : metadataUpstream
      ? 502
      : error.cause instanceof HTTPException
        ? error.cause.status
        : 422;
  return new ApiHttpError(status, {
    code: timeout || status >= 500 || status === 429 ? "upstream_unavailable" : "validation_failed",
    retryable:
      timeout ||
      status === 429 ||
      (metadataUpstream
        ? metadataUpstream.upstreamStatus === 429 || metadataUpstream.upstreamStatus >= 500
        : status >= 500),
    message: timeout
      ? oauthStartTimeoutMessage(error.stage)
      : metadataUpstream
        ? `OAuth provider returned HTTP ${metadataUpstream.upstreamStatus} during ${oauthStartStageLabel(error.stage)}.`
        : error.cause instanceof HTTPException
          ? error.cause.message
          : `Connection setup failed during ${oauthStartStageLabel(error.stage)}.`,
    details: {
      oauthStage: error.stage,
      oauthReason: error.reason,
      // The provider's own reason, so the connect dialog can say why.
      ...(providerRefusal?.refusal ? { providerRefusal: providerRefusal.refusal } : {}),
      ...(providerRefusal?.providerError
        ? {
            providerError: providerRefusal.providerError.error,
            ...(providerRefusal.providerError.description
              ? { providerErrorDescription: providerRefusal.providerError.description }
              : {}),
          }
        : {}),
    },
  });
}

function oauthStartTimeoutMessage(stage: OAuthStartStage): string {
  return `Connection setup timed out during ${oauthStartStageLabel(stage)}. Try again.`;
}

function oauthStartStageLabel(stage: OAuthStartStage): string {
  switch (stage) {
    case "connection_lookup":
      return "connection lookup";
    case "mcp_challenge":
      return "MCP authorization discovery";
    case "protected_resource_metadata":
      return "protected-resource discovery";
    case "authorization_server_metadata":
      return "authorization-server discovery";
    case "client_registration":
      return "OAuth client registration";
    case "state_persist":
      return "OAuth state persistence";
  }
}

function logOAuthVerificationWarning(
  observability: Observability | undefined,
  error: OAuthCallbackStageError,
  _state: OAuthStatePayload,
): void {
  observability?.warn(
    "MCP OAuth tools/list verification failed after token exchange",
    oauthPublicErrorFields(error.cause),
  );
}

export type OAuthPublicErrorFields = {
  errorClass: "OAuthOperationError";
  errorCode: "oauth_operation_failed";
  status?: number;
  origin: "oauth";
};

/** Allowlisted projection for public telemetry; canonical OAuth errors stay exact. */
export function oauthPublicErrorFields(error: unknown): OAuthPublicErrorFields {
  const fields: OAuthPublicErrorFields = {
    errorClass: "OAuthOperationError",
    errorCode: "oauth_operation_failed",
    origin: "oauth",
  };
  try {
    const rawStatus =
      error instanceof HTTPException
        ? error.status
        : error && typeof error === "object"
          ? ((error as { status?: unknown; statusCode?: unknown }).status ??
            (error as { statusCode?: unknown }).statusCode)
          : undefined;
    const status = Number(rawStatus);
    if (Number.isInteger(status) && status >= 100 && status <= 599) fields.status = status;
  } catch {
    // Public telemetry is best-effort. A hostile getter/proxy must never
    // replace the exact OAuth failure with a projection failure.
  }
  return fields;
}

async function oauthErrorFromResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<string | null> {
  return (
    (await readOAuthProviderError(response, "OAuth token error response", signal))?.error ?? null
  );
}

/**
 * The provider's OAuth error (`error`, `error_description`) from a failed
 * response, read within the OAuth response bound, or null when the body is not
 * an OAuth error JSON object. Always consumes or cancels the body.
 */
async function readOAuthProviderError(
  response: Response,
  label: string,
  signal?: AbortSignal,
): Promise<OAuthProviderError | null> {
  const contentType = response.headers.get("content-type") ?? "";
  // application/json and +json types such as application/problem+json.
  if (!/^application\/(?:[\w.-]+\+)?json\b/iu.test(contentType.trim())) {
    await cancelResponseBody(response);
    return null;
  }
  // Consume the original response, not a clone. The pinned transport owns a
  // per-response dispatcher, so leaving the original body unread would retain
  // its socket pool after an error response.
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    label,
    { ...(signal ? { signal } : {}) },
  ).catch(() => null);
  return oauthProviderError(payload);
}

async function verifyMcpToolsList(
  settings: Settings,
  resource: string,
  token: TokenResponse,
  signal: AbortSignal,
  verification?: OAuthProviderProfile["remoteToolVerification"],
  identity?: AccountIdentityVerifier,
  identityBudgetMs: () => number = () => 0,
): Promise<{
  tools: Array<{ name: string; description?: string }>;
  identityCheck?: AccountIdentityCheck;
}> {
  const { listed, identityCheck } = await withMcpStreamableHttpClient(
    {
      url: resource,
      clientName: "opengeni-integration-verify",
      clientVersion: "0.1.0",
      timeoutMs: 10_000,
      requestInit: {
        headers: {
          authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
        },
      },
      fetch: (url, init) =>
        fetchOAuth(url.toString(), settings, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
    },
    async (client) => {
      const toolsResult = await client
        .listTools(undefined, { timeout: 10_000, maxTotalTimeout: 10_000 })
        .catch((error: unknown) => {
          throw legacyMcpClientError(error);
        });
      if (verification) {
        if (!toolsResult.tools.some((tool) => tool.name === verification.toolName))
          throw new Error("Required connector verification tool is unavailable");
        const result = await client.callTool(
          { name: verification.toolName, arguments: verification.arguments },
          { timeout: 10_000, maxTotalTimeout: 10_000 },
        );
        if (result.isError) throw new Error("Authenticated connector verification failed");
        // Discard file metadata. Setup retains only the successful proof and tool descriptors.
      }
      // Identity only labels and de-duplicates accounts: a failure leaves it unknown.
      const toolIdentity =
        identity?.kind === "mcp_tool"
          ? await accountIdentityWithRetry(
              (budgetMs) =>
                mcpToolAccountIdentity(
                  client,
                  identity,
                  toolsResult.tools.map((tool) => tool.name),
                  budgetMs,
                  signal,
                  { tokenResponse: token.raw },
                ),
              identityBudgetMs,
              signal,
            )
          : undefined;
      return { listed: toolsResult, identityCheck: toolIdentity };
    },
  );
  return {
    tools: listed.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
    })),
    ...(identityCheck ? { identityCheck } : {}),
  };
}

/** A verified identity, or the reason it stayed unknown (logged, never fatal). */
type AccountIdentityCheck =
  | { identity: Record<string, string>; failure?: never }
  | { identity?: never; failure: string };

/** Keep time for persisting the connection: identity never consumes the callback deadline. */
const IDENTITY_MAX_MS = 5_000;
const IDENTITY_RESERVE_MS = 5_000;

/** Identity failures that a second read can fix: a slow or briefly failing service. */
function transientIdentityFailure(failure: string): boolean {
  return (
    failure === "timeout" ||
    failure === "request_failed" ||
    failure === "tool_error" ||
    failure === "http_429" ||
    /^http_5\d\d$/u.test(failure)
  );
}

/**
 * Reads an account's identity, and once more when the first read failed in a
 * way a second can fix. An account saved without its identity can't be told
 * apart from the next one connected, so one slow answer shouldn't decide that.
 * Each read gets what `budgetMs` allows when it starts, which keeps the
 * callback's reserve; nothing is retried after the request was aborted.
 * Exported for tests.
 */
export async function accountIdentityWithRetry(
  read: (budgetMs: number) => Promise<AccountIdentityCheck>,
  budgetMs: () => number,
  signal: AbortSignal,
): Promise<AccountIdentityCheck> {
  const first = await read(budgetMs());
  if (!first.failure || !transientIdentityFailure(first.failure) || signal.aborted) return first;
  const remaining = budgetMs();
  if (remaining <= 0) return first;
  const second = await read(remaining);
  return second.failure ? first : second;
}

/** Exported for tests. */
export async function mcpToolAccountIdentity(
  client: McpStreamableHttpClient,
  identity: Extract<AccountIdentityVerifier, { kind: "mcp_tool" }>,
  listedTools: readonly string[],
  budgetMs: number,
  signal: AbortSignal,
  context: AccountIdentityContext = { tokenResponse: {} },
): Promise<AccountIdentityCheck> {
  if (identity.calls.some((call) => !call.optional && !listedTools.includes(call.toolName)))
    return { failure: "tool_missing" };
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  // One budget covers every call; an optional call that cannot run adds nothing.
  const deadline = Date.now() + budgetMs;
  const budget = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
  const payloads: Record<string, unknown>[] = [];
  // Why an optional call added nothing, reported if identity then stays unknown.
  let optionalFailure: string | undefined;
  for (const call of identity.calls) {
    const remainingMs = deadline - Date.now();
    if (!listedTools.includes(call.toolName) || remainingMs <= 0) {
      if (!call.optional) return { failure: "budget_exhausted" };
      optionalFailure ??= remainingMs <= 0 ? "budget_exhausted" : "tool_missing";
      payloads.push({});
      continue;
    }
    try {
      const result = await client.callTool(
        { name: call.toolName, arguments: call.arguments },
        { timeout: remainingMs, maxTotalTimeout: remainingMs, signal: budget },
      );
      if (result.isError && !call.optional) return { failure: "tool_error" };
      if (result.isError) optionalFailure ??= "tool_error";
      payloads.push(result.isError ? {} : mcpToolResultObject(result));
    } catch (error) {
      if (!call.optional) return { failure: identityFailureReason(error) };
      optionalFailure ??= identityFailureReason(error);
      payloads.push({});
    }
  }
  try {
    return { identity: identity.validateIdentity(payloads, context) };
  } catch (error) {
    // A required call answered, so its payload is what failed; only when every call is
    // optional (Notion) does the optional failure explain the missing identity.
    const allOptional = identity.calls.every((call) => call.optional);
    return {
      failure: (allOptional ? optionalFailure : undefined) ?? identityFailureReason(error),
    };
  }
}

function identityFailureReason(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "timeout";
  if (error instanceof Error && /verification failed/u.test(error.message))
    return "invalid_identity";
  // jose reports a rejected signature, issuer, audience or expiry with ERR_J* codes.
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && code.startsWith("ERR_J")) return "invalid_identity";
  return "request_failed";
}

/** A tool result's object payload: structured content, else a JSON text block. */
function mcpToolResultObject(result: {
  structuredContent?: unknown;
  content?: unknown;
}): Record<string, unknown> {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
    try {
      const parsed: unknown = JSON.parse(block.text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // Not JSON; try the next block.
    }
  }
  return {};
}

/**
 * The stable account ID of a sign-in whose account was just verified, for the
 * services that have one (see stableAccountSubjectKeyFor): from the ID token
 * Google returns for "openid", verified with Google's published keys, else
 * from Google's token info for the new access token. Either is accepted only
 * for our own client. Bounded; any failure leaves it unknown, and the verified
 * email still identifies the account as it did before. Exported for tests.
 */
export async function stableAccountIdentity(
  observability: Observability | undefined,
  settings: Settings,
  state: Pick<OAuthStatePayload, "mcpUrl">,
  token: Pick<TokenResponse, "accessToken" | "raw">,
  clientId: string,
  deadline: Pick<OAuthCallbackDeadline, "signal" | "remainingMs">,
): Promise<Record<string, string>> {
  const subjectKey = stableAccountSubjectKeyFor(state.mcpUrl);
  const budgetMs = Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
  if (!subjectKey || budgetMs <= 0) return {};
  const signal = AbortSignal.any([deadline.signal, AbortSignal.timeout(budgetMs)]);
  const readJson = async (url: string, init: RequestInit, label: string) => {
    const response = await fetchOAuth(url, settings, { ...init, signal });
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error(`${label} returned HTTP ${response.status}`);
    }
    const payload = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      label,
      { signal },
    );
    return isRecord(payload) ? payload : {};
  };
  const idToken = token.raw.id_token;
  try {
    if (typeof idToken === "string" && idToken) {
      try {
        const jwks = await readJson(
          GOOGLE_JWKS_URL,
          { method: "GET", headers: { accept: "application/json" } },
          "Google signing keys",
        );
        const keys = jwks as unknown as JSONWebKeySet;
        const { payload } = await jwtVerify(idToken, createLocalJWKSet(keys), {
          issuer: GOOGLE_ID_TOKEN_ISSUERS,
          audience: clientId,
          algorithms: ID_TOKEN_ALGORITHMS,
        });
        return { [subjectKey]: googleSubjectFromClaims(payload, clientId) };
      } catch (error) {
        // An ID token that can't be checked proves nothing; Google's token
        // info for the access token from the same exchange still can.
        observability?.warn("MCP OAuth ID token unverified; reading Google token info", {
          reason: identityFailureReason(error),
        });
      }
    }
    // POSTed so the token never appears in a URL.
    const info = await readJson(
      GOOGLE_TOKENINFO_URL,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ access_token: token.accessToken }).toString(),
      },
      "Google token info",
    );
    return { [subjectKey]: googleSubjectFromClaims(info, clientId) };
  } catch (error) {
    observability?.warn("MCP OAuth stable account identity stayed unknown", {
      reason: identityFailureReason(error),
    });
    return {};
  }
}

/** Reviewed authenticated REST identity read; any failure leaves identity unknown. */
async function verifyHttpAccountIdentity(
  settings: Settings,
  identity: Extract<AccountIdentityVerifier, { kind: "http" }>,
  authorization: string,
  context: AccountIdentityContext,
  budgetMs: number,
  outer: AbortSignal,
): Promise<AccountIdentityCheck> {
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  const signal = AbortSignal.any([outer, AbortSignal.timeout(budgetMs)]);
  try {
    const response = await fetchOAuth(identity.url, settings, {
      method: "GET",
      signal,
      headers: { authorization },
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      return { failure: `http_${response.status}` };
    }
    const payload = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "Connector account verification",
      { signal },
    );
    return { identity: identity.validateIdentity([payload], context) };
  } catch (error) {
    return { failure: identityFailureReason(error) };
  }
}

/**
 * The account a stored login belongs to, read with its own stored credentials
 * through the service's reviewed identity verifier, as a new sign-in's account
 * is read. Undefined when the service has no verifier, the credentials can't
 * be used, or the read fails; never throws for an unusable login.
 */
async function storedLoginAccountIdentity(
  db: Database,
  settings: Settings,
  login: ConnectionMetadata,
  budgetMs: () => number,
  outer: AbortSignal,
): Promise<{ identity: Record<string, string> | undefined; version: number } | undefined> {
  const mcpUrl = login.metadata.mcpUrl;
  if (typeof mcpUrl !== "string" || !mcpUrl) return undefined;
  const identity = accountIdentityVerifierFor(mcpUrl);
  if (!identity) return undefined;
  const startBudget = budgetMs();
  if (startBudget <= 0) return undefined;
  const signal = AbortSignal.any([outer, AbortSignal.timeout(startBudget)]);
  const abandoned = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  abandoned.catch(() => {});
  const resolved = await Promise.race([
    buildConnectionTokenResolver(
      db,
      settings,
    )({
      workspaceId: login.workspaceId,
      ...(login.subjectId ? { subjectId: login.subjectId } : {}),
      serverId: `account-identity:${login.id}`,
      toolName: "tools/list",
      connectionRef: {
        providerDomain: login.providerDomain,
        kind: "oauth2",
        connectionId: login.id,
        subjectScope: login.subjectId ? "subject" : "workspace",
      },
      destinationUrl: mcpUrl,
    }),
    abandoned,
  ]);
  if (resolved.status !== "ok") return undefined;
  const authorization = Object.entries(resolved.headers).find(
    ([name]) => name.toLowerCase() === "authorization",
  )?.[1];
  if (!authorization) return undefined;
  // The row as it stands with the credentials just resolved (after any token
  // refresh): the account is recorded only while the row is still this one.
  const checked = await getConnectionMetadata(db, login.workspaceId, login.id, login.subjectId);
  if (!checked || checked.status !== "active") return undefined;
  const context: AccountIdentityContext = { tokenResponse: {} };
  const check =
    identity.kind === "http"
      ? await accountIdentityWithRetry(
          (ms) => verifyHttpAccountIdentity(settings, identity, authorization, context, ms, signal),
          budgetMs,
          signal,
        )
      : await withMcpStreamableHttpClient(
          {
            url: mcpUrl,
            clientName: "opengeni-integration-verify",
            clientVersion: "0.1.0",
            timeoutMs: startBudget,
            requestInit: { headers: { authorization } },
            fetch: (url, init) =>
              fetchOAuth(url.toString(), settings, {
                ...init,
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
              }),
          },
          async (client) => {
            const listed = await client.listTools(undefined, {
              timeout: startBudget,
              maxTotalTimeout: startBudget,
              signal,
            });
            return await accountIdentityWithRetry(
              (ms) =>
                mcpToolAccountIdentity(
                  client,
                  identity,
                  listed.tools.map((tool) => tool.name),
                  ms,
                  signal,
                  context,
                ),
              budgetMs,
              signal,
            );
          },
        );
  return { identity: check.identity, version: checked.version };
}

/**
 * Before a new, verified account is decided, check again the person's earlier
 * logins of this service that were never confirmed, which would otherwise make
 * it read as account_reconnect_required (see oauth-account-reverify.ts). Best
 * effort: any failure leaves the stored logins, and so today's decision, as
 * they were.
 */
async function reverifyLoginsBeforeDecision(
  observability: Observability | undefined,
  db: Database,
  settings: Settings,
  state: OAuthStatePayload,
  deadline: OAuthCallbackDeadline,
  decision: Omit<Parameters<typeof decideOAuthAccountConnection>[0], "accounts">,
): Promise<void> {
  try {
    const accounts = await runCallbackDatabaseStage(deadline, "reverify", db, async (scopedDb) => {
      const byId = new Map<string, ConnectionMetadata>(
        (await listConnectionsMetadata(scopedDb, state.workspaceId, state.subjectId)).map(
          (connection) => [connection.id, connection] as const,
        ),
      );
      for (const connection of await listOwnConnectionMetadata(scopedDb, {
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        subjectId: state.subjectId,
        reach: "anywhere",
        includeInactive: true,
      }))
        byId.set(connection.id, connection);
      return [...byId.values()];
    });
    const identityBudgetMs = () =>
      Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
    const checkedVersions = new Map<string, number>();
    const confirmed = await reverifyLoginsBlockingNewAccount({
      decision: { ...decision, accounts },
      verify: async (login) => {
        const checked = await storedLoginAccountIdentity(
          db,
          settings,
          login,
          identityBudgetMs,
          deadline.signal,
        );
        if (checked) checkedVersions.set(login.id, checked.version);
        return checked?.identity;
      },
      save: async (login, identity) => {
        // Record the account only on the row version whose credentials were
        // checked, so a reconnect to another account meanwhile is never
        // labelled with the earlier account.
        const current = await getConnectionMetadata(
          db,
          login.workspaceId,
          login.id,
          login.subjectId,
        );
        if (!current || current.status !== "active") return false;
        if (current.version !== checkedVersions.get(login.id)) return false;
        return !!(await transitionConnectionState(db, {
          workspaceId: current.workspaceId,
          connectionId: current.id,
          visibleToSubjectId: current.subjectId,
          expectedVersion: current.version,
          metadata: { ...current.metadata, ...identity },
        }));
      },
      onFailure: (_login, error) =>
        observability?.warn("MCP OAuth earlier login stayed unconfirmed", {
          reason: identityFailureReason(error),
        }),
    });
    if (confirmed)
      observability?.info("MCP OAuth confirmed earlier logins before adding an account", {
        confirmed,
      });
  } catch (error) {
    observability?.warn("MCP OAuth earlier logins were not checked again", {
      reason: identityFailureReason(error),
    });
  }
}

/** OpenID Connect endpoints from authorization server metadata, when they pass
 * the same endpoint checks as every other OAuth URL. */
function advertisedOidcEndpoints(
  metadata: Record<string, unknown>,
  settings: Settings,
): { oidcUserinfoEndpoint?: string; oidcJwksUri?: string } {
  const endpoint = (value: unknown, label: string) => {
    if (typeof value !== "string" || !value) return undefined;
    try {
      return oauthEndpointUrl(value, settings, label);
    } catch {
      return undefined;
    }
  };
  const userinfo = endpoint(metadata.userinfo_endpoint, "OpenID Connect userinfo endpoint");
  const jwks = endpoint(metadata.jwks_uri, "OpenID Connect JWKS");
  return {
    ...(userinfo ? { oidcUserinfoEndpoint: userinfo } : {}),
    ...(jwks ? { oidcJwksUri: jwks } : {}),
  };
}

/** A profile or reviewed verifier already identifies this connection's account. */
function profileIdentifiesAccounts(
  profile: OAuthProviderProfile | null | undefined,
  mcpUrl: string,
): boolean {
  return Boolean(
    profile?.accountIdentityMetadataKeys ||
    profile?.localToolVerification ||
    accountIdentityVerifierFor(mcpUrl),
  );
}

const OIDC_DISCOVERY_MAX_MS = 3_000;

/**
 * The OpenID Connect scopes and endpoints an authorization server advertises:
 * "openid" (plus "email" when listed) and its userinfo endpoint or signing keys.
 * Some servers publish the keys only in their OpenID configuration, which is
 * read once, bounded, and only when it names the same issuer. Never fatal.
 * Exported for tests.
 */
export async function advertisedOidc(
  as: AuthorizationServerMetadata,
  settings: Settings,
  outer: AbortSignal,
): Promise<{
  scopes: string[];
  endpoints: { oidcUserinfoEndpoint?: string; oidcJwksUri?: string };
} | null> {
  const supported = stringArray(as.raw.scopes_supported);
  if (!supported.includes("openid")) return null;
  let endpoints = advertisedOidcEndpoints(as.raw, settings);
  if (!endpoints.oidcUserinfoEndpoint && !endpoints.oidcJwksUri) {
    const signal = AbortSignal.any([outer, AbortSignal.timeout(OIDC_DISCOVERY_MAX_MS)]);
    const issuer = new URL(as.issuer);
    const path = issuer.pathname.replace(/\/+$/u, "");
    for (const url of uniqueStrings([
      `${as.issuer.replace(/\/+$/u, "")}/.well-known/openid-configuration`,
      `${issuer.origin}/.well-known/openid-configuration${path}`,
    ])) {
      try {
        const fetched = await fetchOAuthMetadata(url, settings, signal);
        if (fetched.status !== "present" || fetched.document.issuer !== as.issuer) continue;
        endpoints = advertisedOidcEndpoints(fetched.document, settings);
        break;
      } catch {
        if (signal.aborted) break;
      }
    }
  }
  if (!endpoints.oidcUserinfoEndpoint && !endpoints.oidcJwksUri) return null;
  return {
    scopes: ["openid", ...(supported.includes("email") ? ["email"] : [])],
    endpoints,
  };
}

/**
 * Whether this sign-in can identify its account through OpenID Connect: no
 * profile or reviewed verifier identifies it, the server advertised userinfo or
 * signing keys, and "openid" was requested or granted (a server may leave it
 * out of the scopes it reports). Exported for tests.
 */
export function oidcIdentityEligible(
  state: Pick<
    OAuthStatePayload,
    "mcpUrl" | "oidcUserinfoEndpoint" | "oidcJwksUri" | "authorizeScopes"
  >,
  profile: OAuthProviderProfile | null | undefined,
  scopes: readonly string[],
): boolean {
  if (profileIdentifiesAccounts(profile, state.mcpUrl)) return false;
  return (
    (scopes.includes("openid") || state.authorizeScopes.includes("openid")) &&
    Boolean(state.oidcUserinfoEndpoint || state.oidcJwksUri)
  );
}

const TENANT_ISSUER_PLACEHOLDER = "{tenantid}";

/** An issuer with its `{tenantid}` template restored after URL normalization encoded it. */
function tenantIssuerTemplate(issuer: string): string {
  return issuer.replace(/%7Btenantid%7D/giu, TENANT_ISSUER_PLACEHOLDER);
}

const ID_TOKEN_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];

/** The stable subject plus display claims; never anything else from the token. */
function oidcClaimsIdentity(claims: Record<string, unknown>): Record<string, string> {
  const sub = claims.sub;
  if (typeof sub !== "string" || !sub.trim() || sub.length > 255)
    throw new Error("OpenID Connect account verification failed");
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const email = text(claims.email);
  const name = text(claims.name) ?? text(claims.preferred_username);
  return {
    oidcSubject: sub,
    ...(email ? { oidcEmail: email } : {}),
    ...(name ? { oidcName: name } : {}),
  };
}

/** An id_token signed by the issuer's advertised keys, for this client, unexpired. */
async function verifiedIdTokenIdentity(
  settings: Settings,
  state: Pick<OAuthStatePayload, "issuer" | "clientId" | "oidcJwksUri" | "oidcNonce">,
  idToken: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const response = await fetchOAuth(state.oidcJwksUri!, settings, {
    method: "GET",
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new Error(`OpenID Connect keys returned HTTP ${response.status}`);
  }
  const jwks = await readResponseJsonBounded<JSONWebKeySet>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "OpenID Connect keys",
    { signal },
  );
  const issuer = tenantIssuerTemplate(state.issuer).replace(/\/+$/u, "");
  // A multi-tenant issuer (Microsoft Entra ID's `{tenantid}` template) is
  // checked after the signature, against the token's own tenant.
  const tenantTemplate = issuer.includes(TENANT_ISSUER_PLACEHOLDER);
  const { payload } = await jwtVerify(idToken, createLocalJWKSet(jwks), {
    ...(tenantTemplate ? {} : { issuer: [issuer, `${issuer}/`] }),
    audience: state.clientId,
    algorithms: ID_TOKEN_ALGORITHMS,
  });
  if (tenantTemplate) {
    const tenant = typeof payload.tid === "string" ? payload.tid : "";
    const expected = issuer.replace(TENANT_ISSUER_PLACEHOLDER, tenant);
    if (!/^[0-9a-f-]{36}$/iu.test(tenant) || payload.iss?.replace(/\/+$/u, "") !== expected)
      throw new Error("OpenID Connect account verification failed");
  }
  // A nonce we sent must come back, so an id_token from another sign-in can't be replayed.
  if (state.oidcNonce && payload.nonce !== state.oidcNonce)
    throw new Error("OpenID Connect account verification failed");
  return oidcClaimsIdentity(payload as Record<string, unknown>);
}

/**
 * Generic OpenID Connect account identity: a verified id_token from the token
 * response, else the advertised userinfo endpoint read with the new access
 * token. Bounded like every identity read; any failure leaves it unknown.
 * Exported for tests.
 */
export async function oidcAccountIdentity(
  settings: Settings,
  state: Pick<
    OAuthStatePayload,
    "issuer" | "clientId" | "oidcUserinfoEndpoint" | "oidcJwksUri" | "oidcNonce"
  >,
  token: Pick<TokenResponse, "accessToken" | "tokenType" | "raw">,
  budgetMs: number,
  outer: AbortSignal,
): Promise<AccountIdentityCheck> {
  if (budgetMs <= 0) return { failure: "budget_exhausted" };
  const signal = AbortSignal.any([outer, AbortSignal.timeout(budgetMs)]);
  let failure = "oidc_unavailable";
  const idToken = token.raw.id_token;
  if (typeof idToken === "string" && idToken && state.oidcJwksUri) {
    try {
      return { identity: await verifiedIdTokenIdentity(settings, state, idToken, signal) };
    } catch (error) {
      failure = `id_token_${identityFailureReason(error)}`;
    }
  }
  if (!state.oidcUserinfoEndpoint) return { failure };
  try {
    const response = await fetchOAuth(state.oidcUserinfoEndpoint, settings, {
      method: "GET",
      signal,
      headers: {
        accept: "application/json",
        authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
      },
    });
    if (!response.ok) {
      await cancelResponseBody(response);
      return { failure: `userinfo_http_${response.status}` };
    }
    const claims = await readResponseJsonBounded<Record<string, unknown>>(
      response,
      OAUTH_MAX_RESPONSE_BYTES,
      "OpenID Connect userinfo",
      { signal },
    );
    return { identity: oidcClaimsIdentity(isRecord(claims) ? claims : {}) };
  } catch (error) {
    return { failure: `userinfo_${identityFailureReason(error)}` };
  }
}

async function verifyMcpToolsListNonFatal(
  observability: Observability | undefined,
  settings: Settings,
  state: OAuthStatePayload,
  token: TokenResponse,
  deadline: OAuthCallbackDeadline,
  scopes: readonly string[],
): Promise<{
  metadata:
    | { status: "ok"; checkedAt: string; toolCount: number }
    | { status: "failed"; checkedAt: string; reason: string };
  tools?: Array<{ name: string; description?: string }>;
  providerIdentity?: Record<string, string>;
  /** Set when this sign-in used generic OpenID Connect identity, even if it failed. */
  identityMethod?: "oidc";
  connectionStatus?: "needs_reauth";
}> {
  let grantRejected = false;
  const oidc = oidcIdentityEligible(state, builtInOAuthProfileFor(state), scopes);
  try {
    const profile = builtInOAuthProfileFor(state);
    const local = profile?.localToolVerification;
    let providerIdentity: Record<string, string> | undefined;
    const tools = await deadline.run("tools_list", async (signal) => {
      if (!local || state.mcpUrl !== profile?.requireExactMcpUrl?.url) {
        const identity = local ? undefined : accountIdentityVerifierFor(state.mcpUrl);
        const identityBudgetMs = () =>
          Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS);
        const verified = await verifyMcpToolsList(
          settings,
          state.mcpUrl,
          token,
          signal,
          profile?.remoteToolVerification,
          identity,
          identityBudgetMs,
        );
        const identityCheck =
          identity?.kind === "http"
            ? await accountIdentityWithRetry(
                (budgetMs) =>
                  verifyHttpAccountIdentity(
                    settings,
                    identity,
                    `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
                    { tokenResponse: token.raw },
                    budgetMs,
                    signal,
                  ),
                identityBudgetMs,
                signal,
              )
            : oidc
              ? await oidcAccountIdentity(settings, state, token, identityBudgetMs(), signal)
              : verified.identityCheck;
        providerIdentity = identityCheck?.identity;
        if (identityCheck?.failure)
          observability?.warn("MCP OAuth account identity stayed unknown", {
            reason: identityCheck.failure,
          });
        return verified.tools;
      }
      const response = await fetchOAuth(local.url, settings, {
        method: local.method ?? "POST",
        signal,
        headers: {
          authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
        },
      });
      if (!response.ok) {
        await cancelResponseBody(response);
        throw new Error("Connector token verification failed");
      }
      const payload = await readResponseJsonBounded<Record<string, unknown>>(
        response,
        OAUTH_MAX_RESPONSE_BYTES,
        "Connector token verification",
        { signal },
      );
      grantRejected = local.isRejectedGrant?.(payload) ?? false;
      providerIdentity = local.validateIdentity(payload);
      const verifiedTools = local.toolsForScopes(
        grantedScopes(token.scopeText, state.authorizeScopes, profile),
        settings,
      );
      if (local.required && verifiedTools.length === 0)
        throw new Error("Connector verification did not report an authorized tool scope");
      return verifiedTools;
    });
    return {
      metadata: {
        status: "ok",
        checkedAt: new Date().toISOString(),
        toolCount: tools.length,
      },
      tools,
      ...(providerIdentity ? { providerIdentity } : {}),
      ...(oidc ? { identityMethod: "oidc" as const } : {}),
    };
  } catch (error) {
    const staged =
      error instanceof OAuthCallbackStageError
        ? error
        : new OAuthCallbackStageError("tools_list", "tools_list_failed", error);
    if (staged.reason === "timeout" && deadline.signal.aborted) {
      throw staged;
    }
    const profile = builtInOAuthProfileFor(state);
    if (profile?.localToolVerification?.required || profile?.remoteToolVerification) throw staged;
    logOAuthVerificationWarning(observability, staged, state);
    // OpenID Connect identity comes from the token response or the authorization
    // server, so a failed tools check doesn't stop it from naming the account.
    let providerIdentity: Record<string, string> | undefined;
    if (oidc && !deadline.signal.aborted) {
      const identityCheck = await oidcAccountIdentity(
        settings,
        state,
        token,
        Math.min(IDENTITY_MAX_MS, deadline.remainingMs() - IDENTITY_RESERVE_MS),
        deadline.signal,
      );
      providerIdentity = identityCheck.identity;
      if (identityCheck.failure)
        observability?.warn("MCP OAuth account identity stayed unknown", {
          reason: identityCheck.failure,
        });
    }
    return {
      metadata: {
        status: "failed",
        checkedAt: new Date().toISOString(),
        reason: staged.reason,
      },
      ...(providerIdentity ? { providerIdentity } : {}),
      ...(oidc ? { identityMethod: "oidc" as const } : {}),
      ...(grantRejected ? { connectionStatus: "needs_reauth" as const } : {}),
    };
  }
}

function credentialBundle(
  token: TokenResponse,
  state: OAuthStatePayload,
  client: OAuthClientRegistration,
): Record<string, unknown> {
  return {
    access_token: token.accessToken,
    ...(token.refreshToken ? { refresh_token: token.refreshToken } : {}),
    token_type: token.tokenType,
    ...(token.expiresAt ? { expires_at: token.expiresAt.toISOString() } : {}),
    resource: state.resource,
    resource_parameter_supported: state.resourceParameterSupported,
    mcp_url: state.mcpUrl,
    ...(token.scopeText
      ? { scope: token.scopeText }
      : state.authorizeScopes.length
        ? { scope: state.authorizeScopes.join(" ") }
        : {}),
    token_endpoint: state.tokenEndpoint,
    ...(builtInOAuthProfileFor(state)?.sendScopeOnRefresh && state.authorizeScopes.length
      ? { refresh_scope: state.authorizeScopes.join(" ") }
      : {}),
    client_id: client.clientId,
    // The connection's own client keeps its secret here. A configured
    // client's refresh reads the current secret through the connection's
    // oauth_client binding; its copy here only serves earlier releases.
    ...(client.method === "operator"
      ? legacyOperatorClientSecretCopy(client.clientSecret, client.tokenEndpointAuthMethod)
      : client.clientSecret
        ? {
            client_secret: client.clientSecret,
            token_endpoint_auth_method: client.tokenEndpointAuthMethod,
          }
        : {}),
  };
}

/** The client a connection saved by this callback refreshes with. */
function connectionOAuthClient(
  state: OAuthStatePayload,
  client: OAuthClientRegistration,
): ConnectionOAuthClient {
  if (client.method !== "operator") {
    return ownConnectionOAuthClient({
      clientId: client.clientId,
      tokenEndpoint: state.tokenEndpoint,
    });
  }
  if (!client.operatorKey) {
    throw new Error("operator OAuth client has no configured key");
  }
  return {
    source: "operator",
    key: client.operatorKey,
    clientId: client.clientId,
    tokenEndpoint: state.tokenEndpoint,
  };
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

function canonicalMcpResource(value: string | undefined): string {
  if (!value) {
    throw new HTTPException(400, { message: "mcpUrl is required" });
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HTTPException(422, { message: "MCP resource URL is invalid" });
  }
  url.hash = "";
  return url.toString();
}

function canonicalOAuthResource(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new HTTPException(422, {
      message: "MCP protected resource metadata advertised an invalid resource",
    });
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol === "http:" || url.protocol === "https:") {
      url.hash = "";
      return url.toString();
    }
    return trimmed;
  } catch {
    throw new HTTPException(422, {
      message: "MCP protected resource metadata advertised an invalid resource",
    });
  }
}

function oauthEndpointUrl(rawUrl: string, settings: Settings, label: string): string {
  try {
    return validateHttpUrl(rawUrl, {
      label,
      allowLoopbackHttp: isLocalTestEnvironment(settings.environment),
    });
  } catch (error) {
    if (error instanceof DestinationPolicyError) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
}

async function fetchOAuth(
  rawUrl: string,
  settings: Settings,
  init: RequestInit = {},
  hop = 0,
): Promise<Response> {
  let response: Response;
  try {
    const endpoint = oauthEndpointUrl(rawUrl, settings, "OAuth endpoint");
    response = await pinnedFetch(endpoint, init, settings, {
      label: "OAuth discovery",
      requireHttpsOutsideLocalTest: true,
    });
  } catch (error) {
    if (error instanceof DestinationPolicyError) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
  if (response.status < 300 || response.status >= 400) {
    return response;
  }
  // Discovery is the only redirectable OAuth traffic. Replaying a token
  // exchange, dynamic registration, or authenticated MCP request would send
  // its body and/or credential headers to a provider-controlled Location.
  // Keep this allowlist deliberately narrow so future credential headers fail
  // closed instead of silently becoming redirectable.
  if (!oauthRequestMayFollowRedirect(init)) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth credential-bearing requests may not follow redirects",
    });
  }
  if (hop >= 3) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch exceeded maximum redirect hops",
    });
  }
  const location = response.headers.get("location");
  if (!location) {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch redirect was missing Location",
    });
  }
  let nextUrl: string;
  try {
    nextUrl = new URL(location, rawUrl).toString();
  } catch {
    await cancelResponseBody(response);
    throw new HTTPException(422, {
      message: "OAuth fetch redirect Location was invalid",
    });
  }
  await cancelResponseBody(response);
  return await fetchOAuth(nextUrl, settings, init, hop + 1);
}

function oauthRequestMayFollowRedirect(init: RequestInit): boolean {
  const method = (init.method ?? "GET").toUpperCase();
  if ((method !== "GET" && method !== "HEAD") || init.body != null) {
    return false;
  }
  const headers = new Headers(init.headers);
  return [...headers.keys()].every((name) => name === "accept");
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function chooseAuthorizeScopes(
  requested: string[] | undefined,
  challenged: string[] | undefined,
  supported: string[],
): string[] {
  if (requested?.length) {
    return uniqueStrings(requested);
  }
  if (challenged?.length) {
    return uniqueStrings(challenged);
  }
  return uniqueStrings(supported);
}

export function chooseMcpAuthorizeScopes(input: {
  mcpUrl: string;
  requested: string[] | undefined;
  challenged: string[] | undefined;
  supported: string[];
  authorizationServerScopesSupported?: string[];
  reconnectGrantedScopes?: readonly string[];
}): string[] {
  const profile = builtInOAuthProfileFor({ mcpUrl: input.mcpUrl }) ?? DEFAULT_OAUTH_PROFILE;
  return chooseProfileAuthorizeScopes(profile, input);
}

function chooseProfileAuthorizeScopes(
  profile: OAuthProviderProfile,
  input: {
    requested: string[] | undefined;
    challenged: string[] | undefined;
    supported: string[];
    authorizationServerScopesSupported?: string[];
    /** The existing account's grants; present only when reconnecting it. */
    reconnectGrantedScopes?: readonly string[];
  },
): string[] {
  // Reviewed profiles keep their exact scope contract. A generic long-running
  // connector also needs the AS-advertised refresh grant: the MCP resource's
  // challenge often advertises only its resource permission (e.g. mcp:use).
  if (profile.requestedScopes) {
    const incremental = profile.incrementalScopes;
    if (!incremental || !input.reconnectGrantedScopes) return [...profile.requestedScopes];
    // Keep what the account already holds and add what the reconnect asked
    // for, both bounded by the reviewed list; a first connection never widens.
    const wanted = new Set([...input.reconnectGrantedScopes, ...(input.requested ?? [])]);
    return uniqueStrings([
      ...profile.requestedScopes,
      ...incremental.filter((scope) => wanted.has(scope)),
    ]);
  }
  // A fixed authorization server serves many resources with one client: the
  // grant is always exactly the profile's scopes for this resource, so a
  // caller can never point the client at another resource or API.
  if (profile.fixedAuthorizationServer) {
    return input.authorizationServerScopesSupported?.includes("offline_access")
      ? uniqueStrings([...input.supported, "offline_access"])
      : uniqueStrings(input.supported);
  }
  // Reconnecting with more access (step-up) keeps what the account already
  // holds: asking for only the new scope would narrow the account's grant.
  const stepUp = input.reconnectGrantedScopes && input.requested?.length;
  const scopes = stepUp
    ? uniqueStrings([
        ...(input.reconnectGrantedScopes?.length
          ? input.reconnectGrantedScopes
          : chooseAuthorizeScopes(undefined, input.challenged, input.supported)),
        ...(input.requested ?? []),
      ])
    : chooseAuthorizeScopes(input.requested, input.challenged, input.supported);
  return input.authorizationServerScopesSupported?.includes("offline_access")
    ? uniqueStrings([...scopes, "offline_access"])
    : scopes;
}

/**
 * Added access a reconnect asks for that the account doesn't hold yet, when
 * it is actually requested from the provider. Empty for a plain reconnect.
 */
export function stepUpScopesFor(
  requested: readonly string[] | undefined,
  held: readonly string[] | undefined,
  authorizeScopes: readonly string[],
): { stepUpScopes?: string[] } {
  if (!held || !requested?.length) return {};
  const added = uniqueStrings(
    requested.filter((scope) => !held.includes(scope) && authorizeScopes.includes(scope)),
  );
  return added.length ? { stepUpScopes: added } : {};
}

/**
 * Scopes a full-grant profile asked for that the provider left out: its fixed
 * list, plus the added access this sign-in asked for (a step-up). A person
 * who unticks the added access on the consent page gets a failed attempt
 * with the account unchanged, not an "allowed" that still can't act. A plain
 * reconnect asks for no added access, so a narrower grant is accepted.
 */
export function missingRequiredScopes(
  profile: Pick<
    OAuthProviderProfile,
    "fullRequestedScopesRequired" | "requestedScopes" | "incrementalScopes"
  >,
  asked: readonly string[],
  granted: readonly string[],
): string[] {
  if (!profile.fullRequestedScopesRequired) return [];
  const incremental = new Set(profile.incrementalScopes ?? []);
  const required = uniqueStrings([
    ...(profile.requestedScopes ?? []),
    ...asked.filter((scope) => incremental.has(scope)),
  ]);
  return required.filter((scope) => !granted.includes(scope));
}

function grantedScopes(
  scopeText: string | undefined,
  fallback: string[],
  profile?: OAuthProviderProfile | null,
): string[] {
  if (profile?.reportedScopesRequired && !scopeText) return [];
  if (profile?.normalizeGrantedScopes) return profile.normalizeGrantedScopes(scopeText ?? fallback);
  if (scopeText) {
    return uniqueStrings(scopeText.split(/\s+/).filter(Boolean));
  }
  return fallback;
}

function tokenAuthMethod(
  raw: string | undefined,
  hasSecret: boolean,
): OAuthClientRegistration["tokenEndpointAuthMethod"] {
  if (raw === "client_secret_post" || raw === "client_secret_basic") {
    return raw;
  }
  return hasSecret ? "client_secret_post" : "none";
}

function registrationMethod(value: unknown): OAuthClientRegistration["method"] {
  if (value === "operator" || value === "manual" || value === "cimd" || value === "dcr") {
    return value;
  }
  throw new HTTPException(400, { message: "invalid OAuth state" });
}

function expiresAtFromTokenResponse(payload: Record<string, unknown>): Date | null {
  const expiresAt = stringValue(payload.expires_at);
  if (expiresAt) {
    const parsed = new Date(expiresAt);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const expiresIn =
    typeof payload.expires_in === "number" ? payload.expires_in : Number(payload.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    return new Date(Date.now() + expiresIn * 1000);
  }
  return null;
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function randomPkceVerifier(): string {
  return randomBytes(32).toString("base64url");
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? uniqueStrings(value.filter((entry): entry is string => typeof entry === "string"))
    : [];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requiredString(value: unknown, field: string): string {
  const result = stringValue(value);
  if (!result) {
    throw new HTTPException(400, {
      message: `invalid OAuth state: missing ${field}`,
    });
  }
  return result;
}
