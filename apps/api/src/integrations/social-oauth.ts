import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { claimOAuthAcquisition, finishOAuthAcquisition } from "./oauth-client/acquisition";
import { referenceOAuthState, resolveOAuthStateReference } from "./oauth-state-reference";
import { parseSocialOauthClientsJson, type Settings } from "@opengeni/config";
import {
  OAuthStartResponse,
  oauthSignInToFinishPath,
  type SocialConnection,
  type SocialOAuthProviderId,
  type SocialOAuthStartRequest,
} from "@opengeni/contracts";
import { requireEnvironmentEncryption } from "@opengeni/core";
import type { Observability } from "@opengeni/observability";
import {
  consumeIntegrationOAuthStateNonce,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  loadSocialConnectionCredential,
  updateSocialConnectionCredential,
  upsertSocialOAuthConnection,
  finishConnectOperation,
  getConnectAttempt,
  type Database,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import { OAUTH_MAX_RESPONSE_BYTES, pinnedFetch, readResponseJsonBounded } from "@opengeni/network";
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import {
  connectOwnerStateFields,
  PERSONAL_CONNECTION_PRINCIPAL_MESSAGE,
  personalOwnerStateAccepted,
  personalOwnerVerifiedInState,
} from "../connection-ownership";
import { ApiHttpError } from "../http/api-error";
import {
  oauthCallbackBrowserOutcome,
  oauthStateBrowserBinding,
  type OAuthCallbackBrowser,
  type OAuthStateBrowserBinding,
} from "./oauth-browser-binding";
import { requireConnectOwnerAuthority } from "@opengeni/core";
import {
  integrationBaseUrl,
  oauthStateFailureReturn,
  workspaceIntegrationsPath,
} from "./oauth-client/state";
import { oauthStateTtlMs, requireIntegrationsStateSecret } from "./oauth-state-reference";

// Reddit requires a descriptive, stable User-Agent on every request (token
// endpoint included) and throttles generic ones; X tolerates any.
export const SOCIAL_USER_AGENT = "opengeni:social-connector:v0.1.0 (self-hosted)";

// Same bound as the Slack connector: a hung provider socket must not stall an
// agent turn indefinitely.
export const SOCIAL_TIMEOUT_MS = 10_000;

/**
 * A workspace-owned social account is a workspace setting: its OAuth start ran
 * the full settings check, so the callback accepts a Personal workspace's owner.
 */
const SOCIAL_OWNER_SETTINGS = { personalOwnerSettings: true } as const;

/**
 * OAuth error codes that do not refuse the person's grant, whatever status
 * carries them: the provider is busy, or the deployment's own app credentials
 * are wrong, which signing in again cannot fix.
 */
const GRANT_UNAFFECTED_OAUTH_ERRORS = new Set([
  "slow_down",
  "temporarily_unavailable",
  "server_error",
  "invalid_client",
  "unauthorized_client",
]);

/** Token-endpoint failure that carries enough to tell invalid_grant from a blip. */
export class SocialTokenRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly oauthError: string | null,
  ) {
    super(message);
    this.name = "SocialTokenRequestError";
  }

  /** True only for definitive authorization-server rejections of the grant. */
  get definitive(): boolean {
    if (this.oauthError !== null && GRANT_UNAFFECTED_OAUTH_ERRORS.has(this.oauthError)) {
      return false;
    }
    // Reddit reports invalid_grant with HTTP 200; X uses 400/401.
    return this.status === 400 || this.status === 401 || this.oauthError === "invalid_grant";
  }
}

type SocialProviderDefinition = {
  id: SocialOAuthProviderId;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  defaultScopes: string[];
  // X mandates PKCE S256; Reddit's authorization server does not support it,
  // so Reddit relies on the signed single-use state alone.
  pkce: boolean;
  extraAuthorizeParams: Record<string, string>;
};

export const SOCIAL_OAUTH_PROVIDERS: Record<SocialOAuthProviderId, SocialProviderDefinition> = {
  x: {
    id: "x",
    authorizationEndpoint: "https://x.com/i/oauth2/authorize",
    tokenEndpoint: "https://api.x.com/2/oauth2/token",
    defaultScopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
    pkce: true,
    extraAuthorizeParams: {},
  },
  reddit: {
    id: "reddit",
    authorizationEndpoint: "https://www.reddit.com/api/v1/authorize",
    tokenEndpoint: "https://www.reddit.com/api/v1/access_token",
    defaultScopes: ["identity", "read", "submit", "privatemessages", "history"],
    pkce: false,
    // permanent => Reddit issues a refresh_token instead of a 1h-only grant.
    extraAuthorizeParams: { duration: "permanent" },
  },
};

export type SocialCredentialBundle = {
  provider: SocialOAuthProviderId;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: string;
  scope?: string;
};

/**
 * Provider-transport seam (Slack-connector pattern): production always goes
 * through pinnedFetch; tests inject an in-process provider to exercise the
 * full callback/refresh/tool loop functionally.
 */
export type SocialProviderFetch = (
  url: string,
  init: RequestInit,
  label: string,
) => Promise<Response>;

type SocialOAuthDeps = {
  db: Database;
  settings: Settings;
  observability?: Observability | undefined;
  providerFetch?: SocialProviderFetch | undefined;
  /** See `McpServerOptions.onAccountUse`. */
  onAccountUse?: ((account: string) => void) | undefined;
};

function socialProviderFetch(
  deps: Pick<SocialOAuthDeps, "settings" | "providerFetch">,
  url: string,
  init: RequestInit,
  label: string,
): Promise<Response> {
  if (deps.providerFetch) {
    return deps.providerFetch(url, init, label);
  }
  return pinnedFetch(url, init, deps.settings, {
    label,
    requireHttpsOutsideLocalTest: true,
  });
}

export type SocialOAuthStartContext = {
  connectAttemptId?: string;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  /**
   * False for every principal that cannot own a personal Connection. Resolved
   * by the route from the live authenticated principal, never inferred here.
   */
  personalOwnershipAllowed: boolean;
  requestUrl: string;
  payload: SocialOAuthStartRequest;
  /** How the callback proves it finishes in the starter's browser (oauth-browser-binding.ts). */
  browserBinding: OAuthStateBrowserBinding;
};

type SocialOAuthStatePayload = {
  connectAttemptId?: string;
  kind: "social_oauth";
  accountId: string;
  workspaceId: string;
  subjectId: string;
  ownership: "workspace" | "personal";
  /** Signed proof that a live managed human authorized personal ownership. */
  personalOwnerVerified: boolean;
  provider: SocialOAuthProviderId;
  scopes: string[];
  encryptedPkceVerifier?: string;
  returnPath: string;
  nonce: string;
  iat: number;
} & Partial<OAuthStateBrowserBinding>;

export function socialOAuthClientFor(
  settings: Settings,
  provider: SocialOAuthProviderId,
): { clientId: string; clientSecret?: string | undefined } {
  const configured = parseSocialOauthClientsJson(settings.socialOauthClientsJson)[provider];
  if (!configured) {
    const providerLabel = provider === "x" ? "X" : "Reddit";
    throw new ApiHttpError(503, {
      code: "upstream_unavailable",
      message: `${providerLabel} connection is not configured. An operator must add ${providerLabel} OAuth credentials to OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON.`,
      retryable: false,
      details: { oauthReason: "operator_oauth_app_missing", provider },
    });
  }
  return configured;
}

export function socialOAuthRedirectUri(settings: Settings, requestUrl: string): string {
  return `${integrationBaseUrl(settings.publicBaseUrl, requestUrl)}/v1/social/oauth/callback`;
}

export async function startSocialOAuth(
  deps: SocialOAuthDeps,
  context: SocialOAuthStartContext,
): Promise<OAuthStartResponse> {
  const { settings } = deps;
  const provider = SOCIAL_OAUTH_PROVIDERS[context.payload.provider];
  await withOrganizationIntegrationAcquisition(deps.db, context, [provider.id], async () => {});
  const client = socialOAuthClientFor(settings, provider.id);
  const redirectUri = socialOAuthRedirectUri(settings, context.requestUrl);
  const returnPath = safeReturnPath(
    context.payload.returnPath ?? workspaceIntegrationsPath(context.workspaceId),
  );
  const scopes = uniqueScopes(context.payload.scopes) ?? provider.defaultScopes;
  const verifier = provider.pkce ? randomBytes(32).toString("base64url") : null;
  // Require the encryption key for every provider (not just PKCE ones) so a
  // misconfigured deployment fails here with 503 instead of after the user
  // has already consented at the provider.
  const key = requireEnvironmentEncryption(settings);
  const fullState = createSignedState(requireIntegrationsStateSecret(settings), {
    kind: "social_oauth",
    ...(context.connectAttemptId ? { connectAttemptId: context.connectAttemptId } : {}),
    // Signed record that a live principal was checked; the callback has no
    // principal of its own and enforces exactly this decision.
    ...connectOwnerStateFields(context, context.personalOwnershipAllowed),
    ownership: context.payload.ownership,
    provider: provider.id,
    scopes,
    ...(verifier && key ? { encryptedPkceVerifier: encryptEnvironmentValue(key, verifier) } : {}),
    returnPath,
    ...context.browserBinding,
  });
  // Only a short signed reference goes to the provider (oauth-state-reference.ts).
  const state = await referenceOAuthState(deps.db, settings, {
    flow: "social",
    state: fullState,
    accountId: context.accountId,
    workspaceId: context.workspaceId,
    subjectId: context.subjectId,
    connectAttemptId: context.connectAttemptId,
  });
  const url = new URL(provider.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", scopes.join(" "));
  for (const [param, value] of Object.entries(provider.extraAuthorizeParams)) {
    url.searchParams.set(param, value);
  }
  if (verifier) {
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
  }
  return OAuthStartResponse.parse({
    state,
    authorizationUrl: url.toString(),
    expiresAt: new Date(Date.now() + oauthStateTtlMs).toISOString(),
  });
}

export async function completeSocialOAuthCallback(
  deps: SocialOAuthDeps,
  input: {
    code?: string | undefined;
    state?: string | undefined;
    error?: string | undefined;
    /** What the callback request proves about its browser; see oauth-browser-binding.ts. */
    browser?: OAuthCallbackBrowser | undefined;
    requestUrl: string;
  },
): Promise<{ redirectTo: string; exactReturn?: boolean }> {
  const { db, settings, observability } = deps;
  let state: SocialOAuthStatePayload | null = null;
  // What `state` stands for; the provider itself only ever sees `input.state`.
  let fullState = input.state;
  try {
    fullState = await resolveOAuthStateReference(db, settings, input.state);
    state = readSocialOAuthState(fullState, settings);
  } catch (error) {
    logSocialOAuthFailure(observability, "state_verify", state, error);
    const failure = oauthStateFailureReturn(settings, fullState, {
      providerError: input.error,
    });
    return {
      redirectTo: callbackReturnPath(failure.returnPath, "error", { reason: failure.reason }),
    };
  }
  // Before any attempt is claimed: a consent finished in someone else's browser
  // leaves the starter's attempt untouched.
  const browser = oauthCallbackBrowserOutcome(
    state,
    input.browser,
    Boolean(input.code && !input.error),
  );
  if (browser === "sign_in") return { redirectTo: oauthSignInToFinishPath(input.requestUrl) };
  if (browser === "browser_mismatch")
    return {
      redirectTo: callbackReturnPath(state.returnPath, "error", { reason: "browser_mismatch" }),
    };
  if (state.connectAttemptId && browser === "accepted")
    return completeSocialConnect(deps, state, input);
  // Provider denial / missing code: report before burning the single-use
  // nonce so a user who cancelled at the provider can retry the same flow
  // within the state TTL.
  if (input.error || !input.code) {
    return {
      redirectTo: callbackReturnPath(state.returnPath, "error", {
        // The error param arrives on an unauthenticated request; bound it to
        // known OAuth error-code shape before reflecting it anywhere.
        reason: input.error ? (boundedErrorCode(input.error) ?? "provider_error") : "missing_code",
      }),
    };
  }
  try {
    const consumed = await consumeIntegrationOAuthStateNonce(db, {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      subjectId: state.subjectId,
      nonce: state.nonce,
      expiresAt: new Date(state.iat * 1000 + oauthStateTtlMs),
      now: new Date(),
    });
    if (!consumed) {
      throw new HTTPException(400, { message: "OAuth state has already been used" });
    }
  } catch (error) {
    logSocialOAuthFailure(observability, "state_verify", state, error);
    return {
      redirectTo: callbackReturnPath(state.returnPath, "error", { reason: "state_invalid" }),
    };
  }
  // The signed state proves who STARTED the flow; re-check that the subject
  // still holds the admin grant now, mirroring requireOAuthCallbackGrant in
  // the MCP OAuth client — a grant revoked inside the state TTL must not be
  // able to land a workspace credential.
  try {
    // Only a managed human may own a personal Connection. This callback has no
    // live principal, so it enforces the signed start-time decision; a state
    // minted before that fence existed carries no claim and is refused, which
    // closes the in-flight window across a rolling deploy.
    if (!personalOwnerStateAccepted(state)) {
      throw new HTTPException(422, { message: PERSONAL_CONNECTION_PRINCIPAL_MESSAGE });
    }
    // The shared owner re-check, not a bare membership lookup: a Personal
    // workspace has no membership row, so only the signed claim finds its owner.
    await requireConnectOwnerAuthority(
      db,
      state,
      state.ownership === "workspace" ? "workspace:admin" : "workspace:read",
      null,
      SOCIAL_OWNER_SETTINGS,
    );
  } catch (error) {
    logSocialOAuthFailure(observability, "grant_recheck", state, error);
    return {
      redirectTo: callbackReturnPath(state.returnPath, "error", { reason: "not_authorized" }),
    };
  }
  try {
    const provider = SOCIAL_OAUTH_PROVIDERS[state.provider];
    await withOrganizationIntegrationAcquisition(db, state, [provider.id], async () => {});
    const client = socialOAuthClientFor(settings, provider.id);
    const key = requireEnvironmentEncryption(settings);
    const verifier = state.encryptedPkceVerifier
      ? decryptEnvironmentValue(key, state.encryptedPkceVerifier)
      : null;
    const token = await socialTokenRequest(deps, provider, client, {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: socialOAuthRedirectUri(settings, input.requestUrl),
      ...(verifier ? { code_verifier: verifier } : {}),
    });
    const identity = await fetchSocialIdentity(deps, provider.id, token.accessToken);
    const bundle: SocialCredentialBundle = {
      provider: provider.id,
      accessToken: token.accessToken,
      tokenType: token.tokenType,
      ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
      ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
      ...(token.scope ? { scope: token.scope } : {}),
    };
    const grantedScopes = token.scope ? token.scope.split(/[\s,]+/).filter(Boolean) : state.scopes;
    const acceptedState = state;
    const connection = await withOrganizationIntegrationAcquisition(
      db,
      acceptedState,
      [provider.id],
      async (tx) => {
        await requireConnectOwnerAuthority(
          tx,
          acceptedState,
          acceptedState.ownership === "workspace" ? "workspace:admin" : "workspace:read",
          null,
          SOCIAL_OWNER_SETTINGS,
        );
        return upsertSocialOAuthConnection(tx, {
          accountId: acceptedState.accountId,
          workspaceId: acceptedState.workspaceId,
          subjectId: acceptedState.ownership === "personal" ? acceptedState.subjectId : null,
          provider: provider.id,
          accountHandle: identity.handle,
          accountName: identity.name ?? null,
          externalAccountId: identity.externalAccountId,
          scopes: grantedScopes,
          credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify(bundle)),
          tokenMetadata: publicTokenMetadata(bundle),
        });
      },
    );
    return {
      redirectTo: callbackReturnPath(state.returnPath, "success", {
        connectionId: connection.id,
        provider: provider.id,
        accountHandle: identity.handle,
      }),
    };
  } catch (error) {
    logSocialOAuthFailure(observability, "token_exchange", state, error);
    return {
      redirectTo: callbackReturnPath(state.returnPath, "error", {
        reason: "token_exchange_failed",
      }),
    };
  }
}

/** Durable host setup keeps social credentials in their original domain. The
 * stored origin, not the unauthenticated callback, supplies current authority. */
async function completeSocialConnect(
  deps: SocialOAuthDeps,
  state: SocialOAuthStatePayload,
  input: {
    state?: string | undefined;
    code?: string | undefined;
    error?: string | undefined;
    requestUrl: string;
  },
): Promise<{ redirectTo: string; exactReturn: true }> {
  const stored = await getConnectAttempt(deps.db, state, state.connectAttemptId!);
  if (stored.attempt.providerId !== state.provider || stored.attempt.ownership !== state.ownership)
    throw new HTTPException(400, { message: "Social connection attempt mismatch" });
  const authorize: import("@opengeni/db").ConnectOperationAuthorization = async (
    tx,
    _attempt,
    origin,
  ) => {
    await requireConnectOwnerAuthority(
      tx,
      { ...state, ...(origin ? { externalContinuation: origin } : {}) },
      state.ownership === "workspace" ? "workspace:admin" : "workspace:read",
      origin,
      SOCIAL_OWNER_SETTINGS,
    );
  };
  const operation = {
    attemptId: state.connectAttemptId!,
    operationId: `social:${state.nonce}`,
    inputDigest: createHash("sha256").update(input.state!).digest("hex"),
    authorize,
  };
  try {
    const claim = await claimOAuthAcquisition(
      deps.db,
      state,
      {
        ...operation,
        expectedRevision: stored.attempt.revision,
      },
      state.provider,
      Boolean(input.code && !input.error),
    );
    if (claim.status === "replayed") return { redirectTo: stored.returnUrl, exactReturn: true };
    if (!personalOwnerStateAccepted(state))
      throw new HTTPException(403, { message: PERSONAL_CONNECTION_PRINCIPAL_MESSAGE });
    if (input.error || !input.code) {
      await finishConnectOperation(deps.db, state, {
        ...operation,
        commit: async (_tx, current) => ({
          ...current,
          revision: current.revision + 1,
          state: input.error === "access_denied" ? "cancelled" : "failed",
          nextAction: { type: "none" },
          error: {
            code: "authorization_not_completed",
            message: "Authorization was not completed. Start a new attempt.",
            retryable: false,
          },
        }),
      });
    } else {
      const provider = SOCIAL_OAUTH_PROVIDERS[state.provider];
      const key = requireEnvironmentEncryption(deps.settings);
      const verifier = state.encryptedPkceVerifier
        ? decryptEnvironmentValue(key, state.encryptedPkceVerifier)
        : null;
      const token = await socialTokenRequest(
        deps,
        provider,
        socialOAuthClientFor(deps.settings, provider.id),
        {
          grant_type: "authorization_code",
          code: input.code,
          redirect_uri: socialOAuthRedirectUri(deps.settings, input.requestUrl),
          ...(verifier ? { code_verifier: verifier } : {}),
        },
      );
      const identity = await fetchSocialIdentity(deps, provider.id, token.accessToken);
      const bundle: SocialCredentialBundle = {
        provider: provider.id,
        accessToken: token.accessToken,
        tokenType: token.tokenType,
        ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
        ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
        ...(token.scope ? { scope: token.scope } : {}),
      };
      await finishOAuthAcquisition(
        deps.db,
        state,
        {
          ...operation,
          commit: async (tx, current) => {
            const connection = await upsertSocialOAuthConnection(tx, {
              accountId: state.accountId,
              workspaceId: state.workspaceId,
              ...(current.account
                ? {
                    expectedConnection: {
                      id: current.account.id.slice("social:".length),
                      version: current.account.version!,
                    },
                  }
                : {}),
              subjectId: state.ownership === "personal" ? state.subjectId : null,
              provider: provider.id,
              accountHandle: identity.handle,
              accountName: identity.name ?? null,
              externalAccountId: identity.externalAccountId,
              scopes: token.scope ? token.scope.split(/[\s,]+/).filter(Boolean) : state.scopes,
              credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify(bundle)),
              tokenMetadata: publicTokenMetadata(bundle),
            });
            return {
              ...current,
              revision: current.revision + 1,
              state: "complete",
              credentialsCommitted: true,
              nextAction: { type: "none" },
              account: {
                id: `social:${connection.id}`,
                providerId: provider.id,
                version: connection.version!,
                label: identity.handle,
                ownership: state.ownership,
                status: "connected",
              },
            };
          },
        },
        state.provider,
      );
    }
  } catch (error) {
    // An uncertain exchange stays occupied: do not replay a consumed OAuth code.
    logSocialOAuthFailure(deps.observability, "connect_callback", state, error);
  }
  return { redirectTo: stored.returnUrl, exactReturn: true };
}

export type SocialAccess = {
  connection: SocialConnection;
  bundle: SocialCredentialBundle;
  /** The stored form of `bundle`, to tell whether the connection still holds it. */
  credentialEncrypted: string;
  /**
   * The access token was due for a refresh the provider could not do right
   * now. If it is refused, the refresh token may still work.
   */
  refreshPending?: true;
};

/**
 * Resolves a usable access token for a social connection, refreshing (and
 * persisting the rotated bundle) when the stored token is near expiry. Marks
 * the connection needs_reauth and throws when refresh is impossible so agents
 * surface an actionable error instead of opaque 401s.
 */
export async function freshSocialAccessToken(
  deps: SocialOAuthDeps,
  ref: { workspaceId: string; connectionId: string; subjectId?: string | null },
): Promise<SocialAccess> {
  const { db, settings } = deps;
  const loaded = await loadSocialConnectionCredential(
    db,
    ref.workspaceId,
    ref.connectionId,
    ref.subjectId,
  );
  if (!loaded) {
    throw new Error(`Social connection not found: ${ref.connectionId}`);
  }
  if (loaded.connection.status === "disabled") {
    throw new Error(`Social connection ${ref.connectionId} is disabled`);
  }
  if (!loaded.credentialEncrypted) {
    throw new Error(
      `Social connection ${ref.connectionId} has no stored OAuth credential; reconnect it via the social OAuth flow`,
    );
  }
  deps.onAccountUse?.(socialAccountKey(loaded.connection));
  const key = requireEnvironmentEncryption(settings);
  const bundle = parseSocialCredentialBundle(
    decryptEnvironmentValue(key, loaded.credentialEncrypted),
  );
  if (!socialTokenNeedsRefresh(bundle, new Date())) {
    return {
      connection: loaded.connection,
      bundle,
      credentialEncrypted: loaded.credentialEncrypted,
    };
  }
  if (!bundle.refreshToken) {
    if (!(await markNeedsReauth(deps, ref, loaded.credentialEncrypted))) {
      throw new Error(socialConnectionChangedMessage(ref.connectionId));
    }
    throw new Error(
      `Social connection ${ref.connectionId} token expired and no refresh token is stored; reconnect it`,
    );
  }
  const provider = SOCIAL_OAUTH_PROVIDERS[bundle.provider];
  const client = socialOAuthClientFor(settings, provider.id);
  let token: NormalizedTokenResponse;
  try {
    token = await socialTokenRequest(deps, provider, client, {
      grant_type: "refresh_token",
      refresh_token: bundle.refreshToken,
    });
  } catch (error) {
    const definitive = error instanceof SocialTokenRequestError && error.definitive;
    if (!definitive) {
      // The refresh starts a little early: until the token really expires, a
      // provider that can't refresh it right now must not fail the call.
      if (bundle.expiresAt && new Date(bundle.expiresAt).getTime() > Date.now()) {
        return {
          connection: loaded.connection,
          bundle,
          credentialEncrypted: loaded.credentialEncrypted,
          refreshPending: true,
        };
      }
      // The stored grant may be fine. Fail this call without poisoning
      // durable status.
      throw new Error(
        `Social connection ${ref.connectionId} token could not be refreshed right now; retry later (${errorMessage(error)})`,
        { cause: error },
      );
    }
    // invalid_grant can also mean we LOST a concurrent refresh race: X
    // rotates refresh tokens per use, so the loser's token is already spent.
    // Re-read before declaring the connection dead — if another writer
    // persisted a newer bundle, use that instead of flipping needs_reauth.
    const reloaded = await loadSocialConnectionCredential(
      db,
      ref.workspaceId,
      ref.connectionId,
      ref.subjectId,
    );
    if (
      reloaded?.credentialEncrypted &&
      reloaded.credentialEncrypted !== loaded.credentialEncrypted
    ) {
      const winner = parseSocialCredentialBundle(
        decryptEnvironmentValue(key, reloaded.credentialEncrypted),
      );
      if (!socialTokenNeedsRefresh(winner, new Date())) {
        deps.onAccountUse?.(socialAccountKey(reloaded.connection));
        return {
          connection: reloaded.connection,
          bundle: winner,
          credentialEncrypted: reloaded.credentialEncrypted,
        };
      }
    }
    if (!(await markNeedsReauth(deps, ref, loaded.credentialEncrypted))) {
      throw new Error(socialConnectionChangedMessage(ref.connectionId), { cause: error });
    }
    throw new Error(
      `Social connection ${ref.connectionId} token refresh was rejected; reconnect it (${errorMessage(error)})`,
      { cause: error },
    );
  }
  const refreshed: SocialCredentialBundle = {
    provider: bundle.provider,
    accessToken: token.accessToken,
    tokenType: token.tokenType,
    // X rotates refresh tokens on every use; keep the previous one only when
    // the provider omits a replacement (Reddit re-uses the original).
    refreshToken: token.refreshToken ?? bundle.refreshToken,
    ...(token.expiresAt ? { expiresAt: token.expiresAt } : {}),
    ...(token.scope ? { scope: token.scope } : bundle.scope ? { scope: bundle.scope } : {}),
  };
  const credentialEncrypted = encryptEnvironmentValue(key, JSON.stringify(refreshed));
  const connection =
    (await updateSocialConnectionCredential(db, {
      workspaceId: ref.workspaceId,
      connectionId: ref.connectionId,
      ...(ref.subjectId !== undefined ? { subjectId: ref.subjectId } : {}),
      // A reconnect or disconnect that finished meanwhile stays as it is.
      expectedCredentialEncrypted: loaded.credentialEncrypted,
      credentialEncrypted,
      status: "connected",
      tokenMetadata: publicTokenMetadata(refreshed),
    })) ?? loaded.connection;
  return { connection, bundle: refreshed, credentialEncrypted };
}

// A person's X or Reddit row is reused when they connect another account.
function socialAccountKey(connection: SocialConnection): string {
  return `${connection.id}:${connection.externalAccountId ?? connection.accountHandle}`;
}

export function socialConnectionChangedMessage(connectionId: string): string {
  return `Social connection ${connectionId} changed while this call was running; try again`;
}

/** Whether the row still held this credential, and so now asks for a sign-in. */
export async function markNeedsReauth(
  deps: SocialOAuthDeps,
  ref: { workspaceId: string; connectionId: string; subjectId?: string | null },
  expectedCredentialEncrypted: string,
): Promise<boolean> {
  const marked = await updateSocialConnectionCredential(deps.db, {
    workspaceId: ref.workspaceId,
    connectionId: ref.connectionId,
    ...(ref.subjectId !== undefined ? { subjectId: ref.subjectId } : {}),
    expectedCredentialEncrypted,
    status: "needs_reauth",
  });
  return marked !== null;
}

export function parseSocialCredentialBundle(raw: string): SocialCredentialBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stored social credential is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("stored social credential has an unexpected shape");
  }
  const bundle = parsed as Record<string, unknown>;
  const provider = bundle.provider;
  const accessToken = bundle.accessToken;
  if (
    (provider !== "x" && provider !== "reddit") ||
    typeof accessToken !== "string" ||
    accessToken.length === 0
  ) {
    throw new Error("stored social credential has an unexpected shape");
  }
  return {
    provider,
    accessToken,
    tokenType: typeof bundle.tokenType === "string" ? bundle.tokenType : "Bearer",
    ...(typeof bundle.refreshToken === "string" ? { refreshToken: bundle.refreshToken } : {}),
    ...(typeof bundle.expiresAt === "string" ? { expiresAt: bundle.expiresAt } : {}),
    ...(typeof bundle.scope === "string" ? { scope: bundle.scope } : {}),
  };
}

const REFRESH_SKEW_MS = 120 * 1000;

export function socialTokenNeedsRefresh(bundle: SocialCredentialBundle, now: Date): boolean {
  if (!bundle.expiresAt) {
    return false;
  }
  const expiresAt = new Date(bundle.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) {
    return false;
  }
  return expiresAt.getTime() - now.getTime() <= REFRESH_SKEW_MS;
}

type NormalizedTokenResponse = {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: string;
  scope?: string;
};

async function socialTokenRequest(
  deps: Pick<SocialOAuthDeps, "settings" | "providerFetch">,
  provider: SocialProviderDefinition,
  client: { clientId: string; clientSecret?: string | undefined },
  params: Record<string, string>,
): Promise<NormalizedTokenResponse> {
  const body = new URLSearchParams(params);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
    "user-agent": SOCIAL_USER_AGENT,
  };
  // Reddit always authenticates the token endpoint with HTTP basic (installed
  // apps use an empty secret). X does the same for confidential clients and
  // falls back to a public-client body param otherwise.
  if (provider.id === "reddit" || client.clientSecret) {
    headers.authorization = `Basic ${Buffer.from(
      `${client.clientId}:${client.clientSecret ?? ""}`,
    ).toString("base64")}`;
  }
  if (!headers.authorization || provider.id === "x") {
    body.set("client_id", client.clientId);
  }
  const response = await socialProviderFetch(
    deps,
    provider.tokenEndpoint,
    { method: "POST", headers, body, signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS) },
    "social OAuth token exchange",
  );
  if (!response.ok) {
    const oauthError = await boundedOAuthErrorCode(response);
    throw new SocialTokenRequestError(
      `${provider.id} token endpoint returned HTTP ${response.status}${oauthError ? ` (${oauthError})` : ""}`,
      response.status,
      oauthError,
    );
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "social OAuth token response",
  );
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : null;
  // Reddit reports errors with HTTP 200 + {"error": "..."} on some paths.
  if (!accessToken) {
    const reason = boundedErrorCode(payload.error) ?? "missing_access_token";
    throw new SocialTokenRequestError(
      `${provider.id} token response was invalid: ${reason}`,
      null,
      reason,
    );
  }
  // Capped at 100 years: past what a date can hold this would throw after the
  // provider had already replaced the refresh token.
  const expiresIn = Math.min(Number(payload.expires_in), 100 * 365 * 24 * 60 * 60);
  return {
    accessToken,
    tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
    ...(typeof payload.refresh_token === "string" && payload.refresh_token
      ? { refreshToken: payload.refresh_token }
      : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0
      ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
      : {}),
    ...(typeof payload.scope === "string" && payload.scope ? { scope: payload.scope } : {}),
  };
}

async function boundedOAuthErrorCode(response: Response): Promise<string | null> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "social OAuth token error response",
  ).catch(() => null);
  return boundedErrorCode(payload?.error);
}

function boundedErrorCode(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : null;
}

async function fetchSocialIdentity(
  deps: Pick<SocialOAuthDeps, "settings" | "providerFetch">,
  provider: SocialOAuthProviderId,
  accessToken: string,
): Promise<{ handle: string; name?: string; externalAccountId: string }> {
  const endpoint =
    provider === "x" ? "https://api.x.com/2/users/me" : "https://oauth.reddit.com/api/v1/me";
  const response = await socialProviderFetch(
    deps,
    endpoint,
    {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "user-agent": SOCIAL_USER_AGENT,
      },
      signal: AbortSignal.timeout(SOCIAL_TIMEOUT_MS),
    },
    "social identity lookup",
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${provider} identity lookup returned HTTP ${response.status}`);
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    "social identity response",
  );
  if (provider === "x") {
    const data = payload.data as Record<string, unknown> | undefined;
    const username = typeof data?.username === "string" ? data.username : null;
    const id = typeof data?.id === "string" ? data.id : null;
    if (!username || !id) {
      throw new Error("x identity response was missing data.username or data.id");
    }
    return {
      handle: username,
      externalAccountId: id,
      ...(typeof data?.name === "string" ? { name: data.name } : {}),
    };
  }
  const name = typeof payload.name === "string" ? payload.name : null;
  const id = typeof payload.id === "string" ? payload.id : null;
  if (!name || !id) {
    throw new Error("reddit identity response was missing name or id");
  }
  return { handle: name, externalAccountId: id };
}

function publicTokenMetadata(bundle: SocialCredentialBundle): Record<string, unknown> {
  return {
    tokenType: bundle.tokenType,
    hasRefreshToken: Boolean(bundle.refreshToken),
    ...(bundle.expiresAt ? { expiresAt: bundle.expiresAt } : {}),
    ...(bundle.scope ? { scope: bundle.scope } : {}),
    obtainedAt: new Date().toISOString(),
  };
}

function readSocialOAuthState(
  raw: string | undefined,
  settings: Settings,
): SocialOAuthStatePayload {
  if (!raw) {
    throw new HTTPException(400, { message: "missing OAuth state" });
  }
  const payload = readSignedState(raw, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload || payload.kind !== "social_oauth") {
    throw new HTTPException(400, { message: "invalid or expired OAuth state" });
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const iat = typeof payload.iat === "number" ? payload.iat : NaN;
  if (!Number.isFinite(iat) || nowSeconds - iat > oauthStateTtlMs / 1000 || nowSeconds < iat) {
    throw new HTTPException(400, { message: "invalid or expired OAuth state" });
  }
  const provider = payload.provider;
  if (provider !== "x" && provider !== "reddit") {
    throw new HTTPException(400, { message: "invalid OAuth state: provider" });
  }
  return {
    kind: "social_oauth",
    ...(typeof payload.connectAttemptId === "string"
      ? { connectAttemptId: payload.connectAttemptId }
      : {}),
    accountId: requiredStateString(payload.accountId, "accountId"),
    workspaceId: requiredStateString(payload.workspaceId, "workspaceId"),
    subjectId: requiredStateString(payload.subjectId, "subjectId"),
    ownership: payload.ownership === "personal" ? "personal" : "workspace",
    // Absent on a legacy state, which therefore cannot land a personal owner.
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    provider,
    scopes: Array.isArray(payload.scopes)
      ? payload.scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    ...(typeof payload.encryptedPkceVerifier === "string"
      ? { encryptedPkceVerifier: payload.encryptedPkceVerifier }
      : {}),
    returnPath: safeReturnPath(
      typeof payload.returnPath === "string" ? payload.returnPath : "/integrations",
    ),
    ...oauthStateBrowserBinding(payload),
    nonce: requiredStateString(payload.nonce, "nonce"),
    iat,
  };
}

function requiredStateString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HTTPException(400, { message: `invalid OAuth state: missing ${field}` });
  }
  return value;
}

function uniqueScopes(scopes: string[] | undefined): string[] | null {
  const cleaned = [...new Set((scopes ?? []).map((scope) => scope.trim()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : null;
}

function safeReturnPath(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  const parsed = new URL(value, "https://opengeni.local");
  // `..` segments can normalize back into a `//host` prefix, which browsers
  // resolve as a protocol-relative absolute URL — an open redirect from the
  // unauthenticated callback. Reject the NORMALIZED path, not just the input.
  if (parsed.origin !== "https://opengeni.local" || parsed.pathname.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function callbackReturnPath(
  returnPath: string,
  status: "success" | "error",
  params: Record<string, string>,
): string {
  const url = new URL(returnPath, "https://opengeni.local");
  url.searchParams.set("social_oauth", status);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  // Defense in depth against protocol-relative Location values; state payloads
  // are signed but this function must stay safe for any caller.
  if (url.pathname.startsWith("//")) {
    const fallback = new URL("/integrations", "https://opengeni.local");
    fallback.search = url.search;
    return `${fallback.pathname}${fallback.search}`;
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function logSocialOAuthFailure(
  observability: Observability | undefined,
  stage: string,
  state: SocialOAuthStatePayload | null,
  error: unknown,
): void {
  observability?.error("social OAuth callback failed", {
    "opengeni.social_oauth.stage": stage,
    "opengeni.social_oauth.provider": state?.provider,
    error: errorMessage(error),
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
