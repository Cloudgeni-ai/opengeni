import type { Settings } from "@opengeni/config";
import { type ConnectionMetadata, oauthSignInToFinishPath } from "@opengeni/contracts";
import {
  KNOWN_OAUTH_PROVIDER_ERRORS,
  microsoftAdminConsentUrl,
  oauthProviderError,
} from "@opengeni/contracts/connect";
import {
  builtInIntegrationDuplicatedByEndpoint,
  carryConnectorToolChoices,
  connectSetupPermission,
  integrationKeyForConnectProvider,
  listOwnConnectionMetadata,
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
  turnOnOwnLoginHere,
} from "@opengeni/core";
import {
  type Database,
  claimConnectOperation,
  consumeIntegrationOAuthStateNonce,
  createConnection,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  finishConnectOperation,
  getConnectAttempt,
  isConnectionAccountIdentityConflict,
  listConnectionsMetadata,
  updateConnection,
  withDatabaseStatementTimeout,
} from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import {
  PERSONAL_CONNECTION_PRINCIPAL_MESSAGE,
  personalOwnerStateAccepted,
} from "../../connection-ownership";
import { finishCapabilityAfterConnect } from "../connect-capability-finish";
import { microsoftAuthorizationNotGranted } from "../microsoft-admin-consent";
import {
  ACCOUNT_FAILURES,
  type AccountFailure,
  decideOAuthAccountConnection,
  oauthAccountFailureMessage,
  oauthAccountIdentityKey,
} from "../oauth-account-identity";
import {
  OAUTH_BROWSER_MISMATCH_MESSAGE,
  type OAuthCallbackBrowser,
  oauthCallbackBrowserAccepted,
  oauthCallbackNeedsSignIn,
} from "../oauth-browser-binding";
import {
  DEFAULT_OAUTH_PROFILE,
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
  accountIdentityKeysFor,
  accountMcpUrlGroup,
  builtInOAuthProfileFor,
  stableAccountSubjectKeyFor,
} from "../oauth-profiles";
import { oauthStateTtlMs } from "../oauth-state-reference";
import {
  reverifyLoginsBeforeDecision,
  stableAccountIdentity,
  verifyMcpToolsListNonFatal,
} from "./account-identity";
import { claimOAuthAcquisition, finishOAuthAcquisition } from "./acquisition";
import {
  OAUTH_CALLBACK_DB_STATEMENT_TIMEOUT_MS,
  OAUTH_CALLBACK_DEADLINE_MS,
  OAuthCallbackDeadline,
  OAuthCallbackStageError,
  logOAuthCallbackFailure,
  runCallbackDatabaseStage,
} from "./callback-deadline";
import { clientForState, isConfidentialOAuthClient } from "./client-registration";
import { assertGoogleMcpSetupEnabled } from "./discovery";
import { assertDuplicatedBuiltInIntegrationAllowed, loginAtNewAddress } from "./reconnect";
import { grantedScopes, missingRequiredScopes } from "./scopes";
import {
  INTEGRATIONS_FALLBACK_PATH,
  callbackReturnPath,
  callbackStateResult,
  integrationBaseUrl,
  oauthStateFailureReturn,
  resolveMcpOAuthState,
} from "./state";
import {
  connectionOAuthClient,
  credentialBundle,
  exchangeAuthorizationCode,
} from "./token-exchange";
import type { OAuthCallbackResult, OAuthClientDeps, OAuthStatePayload } from "./types";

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
      const moved =
        state.connectorMoved && state.connectionId ? accounts.get(state.connectionId) : undefined;
      if (moved)
        accounts.set(
          moved.id,
          loginAtNewAddress(moved, {
            providerDomain: state.providerDomain,
            mcpUrl: state.mcpUrl,
            issuer: state.issuer,
          }),
        );
      const decide = (requestedConnectionId: string | undefined) =>
        decideOAuthAccountConnection({
          accounts: [...accounts.values()],
          ownerSubjectId,
          requesterSubjectId: state.subjectId,
          providerDomain: state.providerDomain,
          mcpUrl: state.mcpUrl,
          metadata,
          grantedScopes: scopes,
          identityKeys,
          subjectKey,
          requestedConnectionId,
        });
      let connectionId = state.connectionId;
      let decision = decide(connectionId);
      // Signed in at the moved connector with another account, or one that
      // can't be compared: it is a new login, and the old one stays as it was.
      if (moved && decision.kind === "reject") {
        accounts.delete(moved.id);
        connectionId = undefined;
        decision = decide(undefined);
      }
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
      const reconnected = connectionId ? accounts.get(connectionId) : undefined;
      const previousAccountIdentityKey = reconnected
        ? oauthAccountIdentityKey({
            providerDomain: reconnected.providerDomain,
            mcpUrl: state.mcpUrl,
            metadata: reconnected.metadata,
            identityKeys,
            subjectKey,
          })
        : null;
      const write = connectionId
        ? updateConnection(scopedDb, {
            workspaceId: state.workspaceId,
            connectionId,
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

async function requireOAuthCallbackGrant(
  db: Database,
  state: OAuthStatePayload,
  permission: ReturnType<typeof connectSetupPermission>,
): Promise<void> {
  await requireConnectOwnerAuthority(db, state, permission);
}
