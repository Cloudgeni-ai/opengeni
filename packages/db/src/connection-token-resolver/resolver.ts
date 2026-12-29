import type { McpServerConnectionRef, Settings } from "@opengeni/config";
import {
  type ConnectionCredentialPlacement,
  MCP_DESTINATION_CONNECTION_ERRORS,
  containsSecretReference,
  credentialHeadersHaveSecretReferences,
  isMcpSetupConnectionError,
  isVaultCredentialConnection,
  mcpSetupConnectionError,
} from "@opengeni/contracts";
import type { ConnectionUseAttribution } from "@opengeni/contracts/connection-authority";
import {
  type NangoProxyTransport,
  isNangoConnectionCredential,
  isNangoProviderDomain,
  nangoAuthHeaders,
  nangoIntegrationKeyFromProviderDomain,
} from "@opengeni/contracts/nango";
import { normalizeSlackScopes } from "@opengeni/contracts/slack-rest-mcp";
import { beginMcpPhase, measureMcpPhase } from "@opengeni/observability";
import type { AcceptedConnectionUseContext } from "../connection-authority";
import {
  connectionGrantTokenEndpoint,
  effectiveConnectionOAuthClient,
} from "../connection-oauth-client";
import {
  ConnectionRefreshNotAttemptedError,
  withConnectionRefreshLease,
} from "../connection-refresh-lease";
import { loadCustomApiAppRefreshClient } from "../custom-api-oauth-apps";
import type { Database } from "../database";
import {
  IdJagExchangeError,
  isIdJagCredential,
  refreshIdJagConnectionCredential,
} from "../id-jag-issuer";
import { oauthGrantFamilyForTokenEndpoint } from "../oauth-grant-siblings";
import { connectionBindingMatches, missingRequestedScopes } from "./binding";
import {
  headerMapForPlacements,
  normalizedCredentialHeaders,
  normalizedCredentialPlacements,
} from "./credential-headers";
import { copySelectedResources } from "./destinations";
import {
  ConnectionNotRefreshableError,
  ConnectionRefreshHttpError,
  REFRESH_WINDOW_MS,
  isPermanentRefreshError,
  refreshRefusal,
  stringRecord,
  stringValue,
} from "./oauth-refresh";
import {
  type AuthNeededReason,
  type ConnectionBrokerDeps,
  type ConnectionCredentialLookupInput,
  type ConnectionTokenRefreshInput,
  type ConnectionTokenResolverOptions,
  type CredentialReferenceResolution,
  type ResolveConnectionCredentialInput,
  type ResolveConnectionCredentialResult,
  inflight,
} from "./types";
import { type ConnectionCredentialForBroker, type RefreshTransportOptions } from "./oauth-refresh";

/** last_error of a connection refused along with another one of the same grant. */
export const SHARED_GRANT_REFUSED_ERROR =
  "The provider ended the sign-in this connection shares with another connection of the same account (invalid_grant). Reconnect to restore access.";

/** last_error of a connection whose own server refused its credential. */
function credentialRefusedError(status: number): string {
  return `The server refused the saved credential (HTTP ${status}). Reconnect to restore access.`;
}

function detachGrantSiblingCheck(check: Promise<void>): void {
  void check;
}

export function buildConnectionTokenResolver(
  db: Database,
  settings: Settings,
  deps: ConnectionBrokerDeps,
  options: ConnectionTokenResolverOptions = {},
): (input: ResolveConnectionCredentialInput) => Promise<ResolveConnectionCredentialResult> {
  type CredentialLookupInput = Pick<
    ResolveConnectionCredentialInput,
    "workspaceId" | "connectionRef" | "subjectId"
  > & { expectedAuthorityGeneration?: number };
  const load = async (
    input: CredentialLookupInput,
  ): Promise<ConnectionCredentialForBroker | null> => {
    const subjectOwned = input.connectionRef.subjectScope === "subject";
    if (subjectOwned && !input.subjectId) {
      return null;
    }
    const request: ConnectionCredentialLookupInput = {
      workspaceId: input.workspaceId,
      providerDomain: input.connectionRef.providerDomain,
      allowSubjectOwned: subjectOwned,
      ...(subjectOwned ? { subjectId: input.subjectId! } : {}),
      ...(input.expectedAuthorityGeneration !== undefined
        ? { expectedAuthorityGeneration: input.expectedAuthorityGeneration }
        : {}),
    };
    if (input.connectionRef.connectionId !== undefined) {
      request.connectionId = input.connectionRef.connectionId;
    }
    if (input.connectionRef.kind !== undefined) {
      request.kind = input.connectionRef.kind;
    }
    const credential = await deps.loadCredential(db, settings, request);
    if (!credential) return null;
    if (
      input.expectedAuthorityGeneration !== undefined &&
      credential.authorityGeneration !== input.expectedAuthorityGeneration
    ) {
      return null;
    }
    if (subjectOwned) {
      return credential.subjectId === input.subjectId ? credential : null;
    }
    return credential.subjectId === null ? credential : null;
  };

  const snapshot = async (
    cred: ConnectionCredentialForBroker,
    ref: McpServerConnectionRef,
    destinationUrl: string,
    inputCredentialTarget: "mcp" | "http_api",
    connectionUseAttribution?: ConnectionUseAttribution,
    recordUsage = true,
    acceptedTransports: readonly string[] = [],
    use: {
      serverId: string;
      toolName?: string;
      onBehalfOf?: CredentialReferenceResolution["onBehalfOf"];
      accepted?: AcceptedConnectionUseContext;
    } = { serverId: "" },
  ): Promise<ResolveConnectionCredentialResult> => {
    if (cred.status !== "active") {
      return authNeededForStatus(cred, ref);
    }
    if (!connectionBindingMatches(cred, ref, destinationUrl)) {
      return authNeeded(ref, "missing_connection", cred.id);
    }
    const missingScopes = missingRequestedScopes(
      ref.scopes,
      cred.grantedScopes,
      cred.providerDomain,
    );
    if (missingScopes.length > 0) {
      return {
        status: "auth_needed",
        reason: "insufficient_scope",
        providerDomain: ref.providerDomain,
        ...(ref.provider ? { provider: ref.provider } : {}),
        connectionId: cred.id,
        scopes: missingScopes,
        ...(ref.resource ? { resource: ref.resource } : {}),
        ...(ref.selectedResources
          ? { selectedResources: copySelectedResources(ref.selectedResources) }
          : {}),
      };
    }
    const material = isNangoProviderDomain(cred.providerDomain)
      ? nangoCredentialMaterial(cred, settings, acceptedTransports)
      : credentialMaterialForConnection(cred, inputCredentialTarget);
    if (material.status !== "ok") {
      return {
        status: "auth_needed",
        reason: material.status === "unsupported" ? "unsupported_auth" : "refresh_failed",
        providerDomain: ref.providerDomain,
        ...(ref.provider ? { provider: ref.provider } : {}),
        connectionId: cred.id,
        ...(ref.scopes ? { scopes: ref.scopes } : {}),
        ...(ref.resource ? { resource: ref.resource } : {}),
        ...(ref.selectedResources
          ? { selectedResources: copySelectedResources(ref.selectedResources) }
          : {}),
      };
    }
    let headers = material.headers;
    if (!isVaultCredentialConnection(cred.metadata)) {
      // A reference stored without the shared-key marker (for example a key
      // saved by an older replica during a rolling deploy) is never sent as
      // text and never resolved: only a connection set up as a shared key may
      // read a vault. Fail closed and send nothing.
      if (
        credentialHeadersHaveSecretReferences(material.headers) ||
        material.placements?.some((placement) => containsSecretReference(placement.value))
      )
        return authNeeded(ref, "designated_credential_unavailable", cred.id);
    } else {
      // A shared service connection: its headers hold vault references. Only
      // a workspace-owned header key qualifies, and the values are read only
      // for a real request; the credential-free preflight sends nothing.
      if (cred.subjectId !== null || cred.kind !== "api_key" || material.placements)
        return authNeeded(ref, "unsupported_auth", cred.id);
      if (!recordUsage) headers = {};
      else {
        if (!options.resolveCredentialReferences)
          return authNeeded(ref, "designated_credential_unavailable", cred.id);
        try {
          headers = normalizedCredentialHeaders(
            await options.resolveCredentialReferences({
              connection: {
                id: cred.id,
                accountId: cred.accountId,
                workspaceId: cred.workspaceId,
                providerDomain: cred.providerDomain,
              },
              headers: material.headers,
              serverId: use.serverId,
              ...(use.toolName ? { toolName: use.toolName } : {}),
              ...(use.onBehalfOf ? { onBehalfOf: use.onBehalfOf } : {}),
              destinationUrl,
            }),
          );
        } catch {
          // Missing item, no access, provider down: fail closed. The reason
          // tells the person an admin must fix the shared key; nothing about
          // the item or its value leaves here.
          return authNeeded(ref, "designated_credential_unavailable", cred.id);
        }
      }
    }
    if (recordUsage) {
      await deps.recordUsed(db, cred.workspaceId, cred.id, cred.subjectId);
    }
    // An address the deployment refused or could not find is a fact about the
    // destination, not the credential, and can pass on its own (DNS answers
    // NXDOMAIN while a record is being changed, an allowlist is updated). Keep
    // the connection active and only record what happened; the guard is the
    // exact active version this resolve read, so a reconnect or a newer
    // diagnostic always wins.
    const savedDestinationError = Object.values<string>(MCP_DESTINATION_CONNECTION_ERRORS).find(
      (message) => message === cred.lastError,
    );
    // The row as this resolve last wrote it. Destination writes stay guarded
    // by the version read (one write per resolve), but clearing one bumps the
    // version, so a setup diagnostic the same request saves after it (the
    // address answered, but with an error) targets the new version.
    let current = { version: cred.version, lastError: cred.lastError ?? null };
    const recordDestinationDiagnostic = async (lastError: string | null) => {
      const written = await deps.setStatus(db, cred.workspaceId, "active", lastError, {
        id: cred.id,
        version: cred.version,
        subjectId: cred.subjectId,
      });
      if (written) current = { version: cred.version + 1, lastError };
      return written;
    };
    const destinationDiagnostics =
      recordUsage && inputCredentialTarget === "mcp" && connectionUseAttribution
        ? {
            reportMcpDestinationRefusal: async (
              reason: keyof typeof MCP_DESTINATION_CONNECTION_ERRORS,
            ) =>
              MCP_DESTINATION_CONNECTION_ERRORS[reason] === savedDestinationError
                ? false
                : await recordDestinationDiagnostic(MCP_DESTINATION_CONNECTION_ERRORS[reason]),
            ...(savedDestinationError
              ? { clearMcpDestinationRefusal: () => recordDestinationDiagnostic(null) }
              : {}),
          }
        : {};
    // The server answered setup with an error: a fact about the server, so
    // the connection stays as it is, with its version, and is tried again.
    const recordDiagnostic = deps.recordDiagnostic;
    const savedSetupError = isMcpSetupConnectionError(cred.lastError);
    const recordSetupDiagnostic = async (lastError: string | null) => {
      const written = await recordDiagnostic!(
        db,
        cred.workspaceId,
        lastError,
        { id: cred.id, version: current.version, subjectId: cred.subjectId },
        // Only over what was read, so a concurrent answer isn't lost.
        current.lastError,
      );
      if (written) current = { ...current, lastError };
      return written;
    };
    const setupDiagnostics =
      recordDiagnostic &&
      recordUsage &&
      inputCredentialTarget === "mcp" &&
      connectionUseAttribution &&
      cred.status === "active"
        ? {
            reportMcpSetupFailure: async (status: number) =>
              mcpSetupConnectionError(status) === current.lastError
                ? false
                : await recordSetupDiagnostic(mcpSetupConnectionError(status)),
            ...(savedSetupError ? { clearMcpSetupFailure: () => recordSetupDiagnostic(null) } : {}),
            // Only a key this connection holds itself. An OAuth sign-in is
            // judged by its refresh, and a key read from a vault can be
            // replaced there without this connection changing.
            ...(deps.recordCredentialRefusal &&
            cred.addedByPerson &&
            cred.kind !== "oauth2" &&
            !isVaultCredentialConnection(cred.metadata)
              ? {
                  reportMcpCredentialRefused: (status: number) =>
                    recordRefusedCredential(
                      { ...cred, version: current.version },
                      status,
                      use.accepted,
                    ),
                }
              : {}),
          }
        : {};
    return {
      status: "ok",
      headers,
      ...(material.placements ? { placements: material.placements } : {}),
      connectionId: cred.id,
      connectionVersion: cred.version,
      ...destinationDiagnostics,
      ...setupDiagnostics,
      // Reviewed bridges gate each tool on the provider's actual OAuth grants.
      ...(cred.providerDomain.toLowerCase() === "slack.com"
        ? { grantedScopes: normalizeSlackScopes(cred.grantedScopes) }
        : cred.kind === "oauth2" &&
            // A Nango-managed app's fixed scopes are known only when the
            // integration definition lists them; otherwise the provider decides.
            !(isNangoProviderDomain(cred.providerDomain) && cred.grantedScopes.length === 0)
          ? { grantedScopes: [...cred.grantedScopes] }
          : {}),
      ...(connectionUseAttribution ? { connectionUseAttribution } : {}),
      expiresAt: cred.expiresAt,
      ...(material.proxy ? { proxy: material.proxy } : {}),
    };
  };

  const exchangeToken = async (
    cred: ConnectionCredentialForBroker,
    ref: McpServerConnectionRef,
    signal: AbortSignal | undefined,
  ): Promise<ConnectionTokenRefreshInput> => {
    const transport = { ...options.refreshTransport, ...(signal ? { signal } : {}) };
    const key = deps.keyBytes(settings);
    if (!key) {
      throw new Error("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY is not configured");
    }
    const refreshed = await measureMcpPhase("oauth_refresh", async () => {
      if (isIdJagCredential(cred.credential))
        return refreshAutoConnectedCredential(db, settings, cred, ref, transport);
      // A custom API sign-in refreshes with its app's current client, read
      // here under the refresh lease: never a copy stored with the connection.
      const binding =
        cred.kind === "oauth2" ? effectiveConnectionOAuthClient(settings, cred) : null;
      const customApiApp =
        binding?.source === "custom_api_app"
          ? await loadCustomApiAppRefreshClient(db, key, {
              accountId: cred.accountId,
              workspaceId: cred.workspaceId,
              providerDomain: binding.providerDomain,
            })
          : undefined;
      return deps.refresh(
        cred,
        ref,
        settings,
        transport,
        customApiApp === undefined ? {} : { customApiApp },
      );
    });
    const refreshRecord: ConnectionTokenRefreshInput = {
      id: cred.id,
      version: cred.version,
      workspaceId: cred.workspaceId,
      credentialEncrypted: deps.encrypt(key, JSON.stringify(refreshed.credential)),
      expiresAt: refreshed.expiresAt,
      lastRefreshAt: deps.now(),
      subjectId: cred.subjectId,
    };
    if (refreshed.grantedScopes !== undefined) {
      refreshRecord.grantedScopes = refreshed.grantedScopes;
    }
    if (refreshed.metadata !== undefined) {
      refreshRecord.metadata = refreshed.metadata;
    }
    return refreshRecord;
  };

  const refreshSingleFlight = (
    cred: ConnectionCredentialForBroker,
    ref: McpServerConnectionRef,
    wait = true,
  ): Promise<ConnectionCredentialForBroker> => {
    // A caller whose token still works never joins another request's refresh,
    // and one that must wait never joins a refresh that gives up instead.
    const waiting = `${cred.subjectId ?? "workspace"}:${cred.id}:${cred.version}`;
    const key = wait ? waiting : `${waiting}:ahead`;
    if (!wait && (inflight.has(waiting) || inflight.has(key))) {
      return Promise.reject(new ConnectionRefreshNotAttemptedError());
    }
    const existing = inflight.get(key);
    if (existing) {
      return measureMcpPhase("oauth_wait", () => existing);
    }
    const current = () =>
      load({
        workspaceId: cred.workspaceId,
        connectionRef: { ...ref, connectionId: cred.id },
        ...(cred.subjectId ? { subjectId: cred.subjectId } : {}),
      });
    const leaseWait = beginMcpPhase("oauth_wait");
    const refresh = async () => {
      const outcome = await (deps.withRefreshLease ?? withConnectionRefreshLease)(
        db,
        cred,
        {
          // The claim proved the row still holds exactly this credential.
          exchange: (signal) => {
            leaseWait.end();
            return exchangeToken(cred, ref, signal);
          },
          record: (lease, refreshed) =>
            deps.recordRefresh(db, { ...refreshed, ...(lease ? { lease } : {}) }),
        },
        { wait },
      );
      leaseWait.end();
      const latest = await current();
      if (outcome.status === "completed") {
        // A record that lost its lease adopts whatever is connected now.
        if (latest && (outcome.recorded || latest.status === "active")) return latest;
        throw new Error("connection credential changed during token refresh");
      }
      // Another process rotated it while this request waited. Never exchange
      // the old token again, or switch to another authority generation.
      if (!latest || latest.authorityGeneration !== cred.authorityGeneration)
        throw new Error("Connection authority changed before token refresh");
      return latest;
    };
    const promise = refresh().finally(() => {
      // A failed claim must also close the diagnostic interval.
      leaseWait.end("failed");
      if (inflight.get(key) === promise) {
        inflight.delete(key);
      }
    });
    inflight.set(key, promise);
    return promise;
  };

  /** The connection as stored now, while the token a failed refresh was to replace still works. */
  const stillUsable = async (
    cred: ConnectionCredentialForBroker,
    ref: McpServerConnectionRef,
  ): Promise<ConnectionCredentialForBroker | null> => {
    const latest = await load({
      workspaceId: cred.workspaceId,
      connectionRef: { ...ref, connectionId: cred.id },
      ...(cred.subjectId ? { subjectId: cred.subjectId } : {}),
    }).catch(() => null);
    return latest?.status === "active" &&
      latest.authorityGeneration === cred.authorityGeneration &&
      (latest.expiresAt === null || latest.expiresAt > deps.now())
      ? latest
      : null;
  };

  /**
   * Moves a connection whose provider refused its grant to needs_reauth (or
   * lets the provider adapter own that) and tells the owner once. True when
   * this call made the transition (or the adapter owned it).
   */
  const recordPermanentRefreshFailure = async (
    cred: ConnectionCredentialForBroker,
    error: ConnectionRefreshHttpError,
    use?: AcceptedConnectionUseContext,
    lastError: string = error.message,
  ): Promise<boolean> => {
    if (options.transitionPermanentRefreshFailure) {
      try {
        const handled = await options.transitionPermanentRefreshFailure({
          workspaceId: cred.workspaceId,
          connectionId: cred.id,
          connectionVersion: cred.version,
          subjectId: cred.subjectId,
          providerDomain: cred.providerDomain,
          httpStatus: error.httpStatus,
          oauthErrorCode: error.oauthErrorCode,
        });
        if (handled) return true;
      } catch {
        // Falls back to the generic transition.
      }
    }
    const transitioned = await deps
      // A personal credential may originate outside the workspace
      // consuming it. Apply the CAS to the same row we refreshed.
      .setStatus(db, cred.workspaceId, "needs_reauth", lastError, {
        id: cred.id,
        version: cred.version,
        subjectId: cred.subjectId,
      })
      .catch(() => false);
    if (!transitioned) return false;
    await tellOwnerNeedsReauth(cred, error.httpStatus, use);
    return true;
  };

  /** Tells the owner that this call moved the connection to needs_reauth. */
  const tellOwnerNeedsReauth = async (
    cred: ConnectionCredentialForBroker,
    httpStatus: number,
    use?: AcceptedConnectionUseContext,
  ): Promise<void> => {
    if (!options.onConnectionNeedsReauth) return;
    try {
      await options.onConnectionNeedsReauth({
        workspaceId: cred.workspaceId,
        connectionId: cred.id,
        subjectId: cred.subjectId,
        providerDomain: cred.providerDomain,
        httpStatus,
        ...(use
          ? {
              use: {
                workspaceId: use.workspaceId,
                sessionId: use.sessionId,
                turnId: use.turnId,
                attemptId: use.attemptId,
                executionGeneration: use.executionGeneration,
              },
            }
          : {}),
      });
    } catch {
      // Telling the owner never changes the credential result.
    }
  };

  /**
   * The connector's own server refused this exact credential. Stops the
   * connection, and tells the owner once, when that confirms an earlier
   * refusal. True when this call stopped it.
   */
  const recordRefusedCredential = async (
    cred: ConnectionCredentialForBroker,
    status: number,
    use?: AcceptedConnectionUseContext,
  ): Promise<boolean> => {
    if (!deps.recordCredentialRefusal || !cred.addedByPerson) return false;
    const stopped = await deps
      .recordCredentialRefusal(
        db,
        cred.workspaceId,
        { status, reauthError: credentialRefusedError(status), at: deps.now() },
        { id: cred.id, version: cred.version, subjectId: cred.subjectId },
      )
      .catch(() => false);
    if (stopped) await tellOwnerNeedsReauth(cred, status, use);
    return stopped;
  };

  /**
   * A provider that ends a whole grant (see OAuthGrantFamily) refused this
   * connection's grant with invalid_grant. Every other active connection that
   * may hold the same grant, wherever it is, is refreshed with its own token
   * under its own lease: only one the provider refuses too moves to
   * needs_reauth, through the normal path. One token's invalid_grant doesn't
   * prove the grant ended (a password change, the per-client token cap or an
   * unused token's expiry ends only that token), so a sibling that still
   * works stays connected. Runs detached from the failing resolve; best
   * effort, never changes its result.
   */
  const checkGrantSiblings = async (cred: ConnectionCredentialForBroker): Promise<void> => {
    if (!deps.findGrantReauthSiblings) return;
    // The endpoint and client the refresh itself used.
    const family = oauthGrantFamilyForTokenEndpoint(connectionGrantTokenEndpoint(settings, cred));
    const clientId = stringValue(cred.credential.client_id) ?? stringValue(cred.metadata.clientId);
    if (!family || !clientId) return;
    const siblings = await deps.findGrantReauthSiblings(db, {
      connectionId: cred.id,
      clientId,
      family,
    });
    for (const sibling of siblings ?? []) {
      const ref: McpServerConnectionRef = {
        providerDomain: sibling.providerDomain,
        connectionId: sibling.connectionId,
        kind: "oauth2",
        subjectScope: sibling.subjectId ? "subject" : "workspace",
      };
      try {
        const current = await load({
          workspaceId: sibling.workspaceId,
          connectionRef: ref,
          ...(sibling.subjectId ? { subjectId: sibling.subjectId } : {}),
        });
        if (!current || current.status !== "active" || current.version !== sibling.version) {
          continue;
        }
        try {
          await refreshSingleFlight(current, ref);
        } catch (error) {
          if (isPermanentRefreshError(error)) {
            await recordPermanentRefreshFailure(
              current,
              error,
              undefined,
              error.oauthErrorCode === "invalid_grant" ? SHARED_GRANT_REFUSED_ERROR : error.message,
            );
          }
        }
      } catch {
        // One sibling never stops the others.
      }
    }
  };

  return async (input) => {
    const credentialResolutionMode = input.credentialResolutionMode ?? "execution";
    let ref = input.connectionRef;
    let subjectId = input.subjectId;
    let credentialWorkspaceId = input.workspaceId;
    let expectedAuthorityGeneration = input.expectedAuthorityGeneration;
    let connectionUseAttribution: ConnectionUseAttribution | undefined;
    if (ref.authoritySource === "host") {
      return authNeeded(ref, "unsupported_auth", ref.connectionId);
    }
    // Repository-scoped provider bindings require a broker that can prove the
    // selected-resource boundary. The generic standalone credential store has
    // no provider-specific containment adapter, so it must fail closed instead
    // of handing an account-wide token to the configured endpoint.
    if (ref.selectedResources) {
      return authNeeded(ref, "resource_scope_unavailable", ref.connectionId);
    }
    if (input.connectionUseContext !== undefined) {
      if (!deps.authorizeAcceptedUse) {
        return authNeeded(
          ref,
          ref.subjectScope === "subject" ? "personal_authority_unavailable" : "missing_connection",
          ref.connectionId,
        );
      }
      const connectionUseContext = input.connectionUseContext;
      const authorization = await measureMcpPhase(
        "provider_authorization",
        () =>
          deps.authorizeAcceptedUse!(db, {
            ...connectionUseContext,
            serverId: input.serverId,
            ...(ref.connectionId ? { connectionId: ref.connectionId } : {}),
            providerDomain: ref.providerDomain,
            ...(ref.kind ? { connectionKind: ref.kind } : {}),
            subjectScope: ref.subjectScope === "subject" ? "subject" : "workspace",
            // An owner binding belongs only to the personal lanes. Interactive
            // turns stamp the initiating human's subjectId on every credential
            // request regardless of ref scope; forwarding it for a workspace ref
            // would make the 0279 workspace lane deny the ambient shared row.
            ...(ref.subjectScope === "subject" && subjectId ? { ownerSubjectId: subjectId } : {}),
          }),
        (result) => (result.status === "authorized" ? "completed" : "rejected"),
      );
      if (authorization.status === "denied") {
        return authNeeded(
          ref,
          ref.subjectScope === "subject" ? "personal_authority_unavailable" : "missing_connection",
          ref.connectionId,
        );
      }
      if (
        expectedAuthorityGeneration !== undefined &&
        authorization.attribution.connectionGeneration !== expectedAuthorityGeneration
      ) {
        return authNeeded(
          ref,
          authorityReasonForScope(ref.subjectScope === "subject"),
          ref.connectionId,
        );
      }
      connectionUseAttribution = authorization.attribution;
      expectedAuthorityGeneration = authorization.attribution.connectionGeneration;
      const expectedPersonal = authorization.attribution.scope !== "workspace";
      credentialWorkspaceId = authorization.originWorkspaceId;
      subjectId = authorization.attribution.ownerSubjectId ?? undefined;
      ref = {
        ...ref,
        connectionId: authorization.attribution.connectionId,
        kind: authorization.connectionKind,
        subjectScope: expectedPersonal ? "subject" : "workspace",
      };
    }
    if (ref.subjectScope === "subject" && !subjectId) {
      return authNeeded(ref, "personal_authority_unavailable", ref.connectionId);
    }
    let cred: ConnectionCredentialForBroker | null;
    try {
      cred = await load({
        workspaceId: credentialWorkspaceId,
        connectionRef: ref,
        ...(subjectId ? { subjectId } : {}),
        ...(expectedAuthorityGeneration !== undefined ? { expectedAuthorityGeneration } : {}),
      });
    } catch {
      return authNeeded(ref, "refresh_failed");
    }
    if (!cred) {
      return authNeeded(ref, "missing_connection");
    }
    if (cred.status !== "active") {
      return authNeededForStatus(cred, ref);
    }
    // Reject an audience/destination mismatch before any provider-side refresh
    // or usage update. Refreshing first would still create an unauthorized
    // external side effect even though the token was never sent to the target.
    if (!connectionBindingMatches(cred, ref, input.destinationUrl)) {
      return authNeeded(ref, "missing_connection", cred.id);
    }
    const now = deps.now();
    if (
      credentialResolutionMode === "preflight" &&
      cred.kind === "oauth2" &&
      (input.forceRefresh === true ||
        (cred.expiresAt !== null &&
          cred.expiresAt.getTime() <= now.getTime() &&
          !(
            input.preflightAcceptsRefreshableExpiry === true &&
            (stringValue((cred.credential as { refresh_token?: unknown }).refresh_token) ||
              isIdJagCredential(cred.credential))
          )))
    ) {
      return authNeeded(ref, "refresh_failed", cred.id);
    }
    if (
      credentialResolutionMode === "execution" &&
      shouldRefresh(cred, input.forceRefresh === true, now)
    ) {
      const works = input.forceRefresh !== true && cred.expiresAt !== null && cred.expiresAt > now;
      try {
        cred = await refreshSingleFlight(cred, ref, !works);
      } catch (error) {
        // Only a rejected grant may poison the connection; transient failures
        // (network errors, AS 5xx) leave it active so the next resolve retries.
        if (isPermanentRefreshError(error)) {
          const moved = await recordPermanentRefreshFailure(
            cred,
            error,
            input.connectionUseContext,
          );
          // Only the request that moved it checks the siblings, not every
          // request that waited on the same refused refresh.
          if (moved && error.oauthErrorCode === "invalid_grant" && deps.findGrantReauthSiblings) {
            (options.scheduleGrantSiblingCheck ?? detachGrantSiblingCheck)(
              checkGrantSiblings(cred).catch(() => undefined),
            );
          }
        } else if (
          // The server just refused setup's token (a request without a tool
          // name), and there is no refresh token to get another one with.
          error instanceof ConnectionNotRefreshableError &&
          input.forceRefresh === true &&
          input.connectionUseContext !== undefined &&
          (input.credentialTarget ?? "mcp") === "mcp" &&
          (input.toolName ?? input.toolId) === undefined &&
          !stringValue((cred.credential as { refresh_token?: unknown }).refresh_token)
        ) {
          await recordRefusedCredential(cred, 401, input.connectionUseContext);
        } else if (
          !(error instanceof ConnectionNotRefreshableError) &&
          // Another request is refreshing it, and this one didn't need to wait.
          !(works && error instanceof ConnectionRefreshNotAttemptedError)
        ) {
          options.onTransientRefreshFailure?.({ connectionId: cred.id });
        }
        // A token refreshed ahead of its expiry still works until then, unless
        // the destination just rejected it (forceRefresh).
        const usable =
          input.forceRefresh === true || isPermanentRefreshError(error)
            ? null
            : await stillUsable(cred, ref);
        if (!usable) return authNeeded(ref, "refresh_failed", cred.id);
        cred = usable;
      }
    }
    if (
      expectedAuthorityGeneration !== undefined &&
      cred.authorityGeneration !== expectedAuthorityGeneration
    ) {
      return authNeeded(ref, authorityReasonForScope(ref.subjectScope === "subject"), cred.id);
    }
    return await snapshot(
      cred,
      ref,
      input.destinationUrl,
      input.credentialTarget ?? "mcp",
      connectionUseAttribution,
      credentialResolutionMode === "execution",
      input.acceptedTransports ?? [],
      {
        serverId: input.serverId,
        ...((input.toolName ?? input.toolId) ? { toolName: input.toolName ?? input.toolId } : {}),
        ...(input.connectionUseContext ? { accepted: input.connectionUseContext } : {}),
        onBehalfOf: {
          ...((subjectId ?? input.subjectId) ? { subjectId: (subjectId ?? input.subjectId)! } : {}),
          ...(input.connectionUseContext
            ? {
                sessionId: input.connectionUseContext.sessionId,
                turnId: input.connectionUseContext.turnId,
              }
            : {}),
        },
      },
    );
  };
}

function authorityReasonForScope(personal: boolean): AuthNeededReason {
  return personal ? "personal_authority_unavailable" : "missing_connection";
}

/**
 * An auto-connected login has no refresh token: a new ID-JAG is signed for
 * its owner and redeemed. The app refusing it is permanent, like a refused
 * refresh token; not reaching the app is not.
 */
async function refreshAutoConnectedCredential(
  db: Database,
  settings: Settings,
  cred: ConnectionCredentialForBroker,
  ref: McpServerConnectionRef,
  transport: RefreshTransportOptions | undefined,
): Promise<{
  credential: Record<string, unknown>;
  expiresAt: Date | null;
  grantedScopes?: string[];
  metadata?: Record<string, unknown>;
}> {
  try {
    return await refreshIdJagConnectionCredential(db, settings, cred, ref, transport ?? {});
  } catch (error) {
    if (error instanceof IdJagExchangeError)
      throw refreshRefusal(
        error.httpStatus === 0 ? 503 : error.httpStatus,
        error.oauthErrorCode,
        { deploymentClient: false },
        error.message,
      );
    throw error;
  }
}

function shouldRefresh(cred: ConnectionCredentialForBroker, force: boolean, now: Date): boolean {
  // Nango refreshes provider tokens itself; there is nothing to refresh here.
  if (cred.kind !== "oauth2" || isNangoProviderDomain(cred.providerDomain)) {
    return false;
  }
  if (force) {
    return true;
  }
  if (!cred.expiresAt) {
    return false;
  }
  return cred.expiresAt.getTime() <= now.getTime() + REFRESH_WINDOW_MS;
}

function authNeeded(
  ref: McpServerConnectionRef,
  reason: AuthNeededReason,
  connectionId?: string,
): ResolveConnectionCredentialResult {
  return {
    status: "auth_needed",
    reason,
    providerDomain: ref.providerDomain,
    ...(ref.provider ? { provider: ref.provider } : {}),
    ...(connectionId ? { connectionId } : {}),
    ...(ref.scopes ? { scopes: ref.scopes } : {}),
    ...(ref.resource ? { resource: ref.resource } : {}),
    ...(ref.selectedResources
      ? { selectedResources: copySelectedResources(ref.selectedResources) }
      : {}),
  };
}

function authNeededForStatus(
  cred: ConnectionCredentialForBroker,
  ref: McpServerConnectionRef,
): ResolveConnectionCredentialResult {
  if (cred.status === "revoked") {
    return authNeeded(ref, "missing_connection", cred.id);
  }
  return authNeeded(
    ref,
    cred.expiresAt && cred.expiresAt.getTime() <= Date.now() ? "expired" : "refresh_failed",
    cred.id,
  );
}

/**
 * Normalizes an OAuth token_type into the Authorization scheme to send. RFC 6750
 * says the scheme is case-insensitive, but some MCP servers (e.g. Linear) reject
 * a lowercase `bearer` — so a `bearer`/`BEARER` (or absent) token_type is sent as
 * the canonical `Bearer`. A non-bearer scheme is passed through unchanged.
 */
export function normalizeBearerScheme(tokenType: string | null | undefined): string {
  return !tokenType || /^bearer$/i.test(tokenType) ? "Bearer" : tokenType;
}

type ConnectionCredentialMaterial =
  | {
      status: "ok";
      headers: Record<string, string>;
      placements?: ConnectionCredentialPlacement[];
      proxy?: NangoProxyTransport;
    }
  | { status: "invalid" | "unsupported" };

function nangoCredentialMaterial(
  cred: ConnectionCredentialForBroker,
  settings: Settings,
  acceptedTransports: readonly string[],
): ConnectionCredentialMaterial {
  // Fail closed: a caller that cannot route through the proxy, or a
  // deployment without the Nango key, gets no headers at all.
  if (!acceptedTransports.includes("nango_proxy") || !settings.nangoSecretKey)
    return { status: "unsupported" };
  const credential = cred.credential;
  if (
    !isNangoConnectionCredential(credential) ||
    nangoIntegrationKeyFromProviderDomain(cred.providerDomain) !== credential.integrationKey
  )
    return { status: "invalid" };
  return {
    status: "ok",
    headers: nangoAuthHeaders({
      secretKey: settings.nangoSecretKey,
      nangoConnectionId: credential.nangoConnectionId,
      providerConfigKey: credential.providerConfigKey,
    }),
    proxy: {
      kind: "nango_proxy",
      baseUrl: settings.nangoApiBaseUrl,
      integrationKey: credential.integrationKey,
      providerConfigKey: credential.providerConfigKey,
      nangoConnectionId: credential.nangoConnectionId,
    },
  };
}

function credentialMaterialForConnection(
  cred: ConnectionCredentialForBroker,
  target: "mcp" | "http_api",
): ConnectionCredentialMaterial {
  if (cred.kind === "oauth2") {
    const accessToken = stringValue((cred.credential as { access_token?: unknown }).access_token);
    if (!accessToken) {
      return { status: "invalid" };
    }
    return {
      status: "ok",
      headers: {
        authorization: `${normalizeBearerScheme(stringValue((cred.credential as { token_type?: unknown }).token_type))} ${accessToken}`,
      },
    };
  }
  const rawPlacements = (cred.credential as { placements?: unknown }).placements;
  if (rawPlacements !== undefined) {
    let placements: ConnectionCredentialPlacement[];
    try {
      placements = normalizedCredentialPlacements(rawPlacements);
    } catch {
      return { status: "invalid" };
    }
    if (target !== "http_api" && placements.some((placement) => placement.carrier !== "header")) {
      return { status: "unsupported" };
    }
    return {
      status: "ok",
      headers: headerMapForPlacements(placements),
      placements,
    };
  }
  try {
    const headers = normalizedCredentialHeaders(
      stringRecord((cred.credential as { headers?: unknown }).headers) ?? {},
    );
    return { status: "ok", headers };
  } catch {
    return { status: "invalid" };
  }
}
