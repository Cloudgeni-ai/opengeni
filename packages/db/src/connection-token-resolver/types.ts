import type {
  McpServerConnectionRef,
  Settings,
  environmentsEncryptionKeyBytes,
} from "@opengeni/config";
import type {
  ConnectionCredentialPlacement,
  ConnectionKind,
  ConnectionStatus,
  MCP_DESTINATION_CONNECTION_ERRORS,
  McpConnectionResourceScope,
  McpCredentialAuthNeededReason,
} from "@opengeni/contracts";
import type { ConnectionUseAttribution } from "@opengeni/contracts/connection-authority";
import type { NangoProxyTransport } from "@opengeni/contracts/nango";
import type {
  AcceptedConnectionUseContext,
  AcceptedConnectionUseResolution,
} from "../connection-authority";
import type {
  ConnectionRefreshLease,
  withConnectionRefreshLease,
} from "../connection-refresh-lease";
import type { Database } from "../database";
import type { encryptEnvironmentValue } from "../environment-crypto";
import type { OAuthGrantLookup, OAuthGrantSibling } from "../oauth-grant-siblings";
import type { refreshOAuthConnectionCredential } from "./oauth-refresh";
import type { ConnectionCredentialForBroker, RefreshTransportOptions } from "./oauth-refresh";

export type ConnectionCredentialLookupInput = {
  workspaceId: string;
  connectionId?: string;
  providerDomain: string;
  kind?: ConnectionKind;
  subjectId?: string | null;
  allowSubjectOwned?: boolean;
  expectedAuthorityGeneration?: number;
};

export type ConnectionTokenRefreshInput = {
  id: string;
  version: number;
  workspaceId: string;
  credentialEncrypted: string;
  expiresAt: Date | null;
  grantedScopes?: string[];
  metadata?: Record<string, unknown>;
  lastRefreshAt: Date;
  subjectId?: string | null;
  /**
   * The claim this answer was obtained under. The write then requires that
   * claim, on the credential it covered, instead of the version read: a
   * diagnostic saved meanwhile must not discard a rotated token.
   */
  lease?: ConnectionRefreshLease;
};

export type ConnectionStatusGuard = {
  id: string;
  version: number;
  subjectId?: string | null;
};

export type ResolveConnectionCredentialResult =
  | {
      status: "ok";
      headers: Record<string, string>;
      /** Credential authority is owned by the embedding host, not the native connection store. */
      authoritySource?: "host";
      /** Present when the credential bundle or embedding host supplied explicit placements. */
      placements?: ConnectionCredentialPlacement[];
      connectionId: string;
      /** Exact durable version when the credential came from the local connection store. */
      connectionVersion?: number;
      /**
       * Record that MCP setup could not use the connector's address, on the
       * exact native credential version that was used. The connection stays
       * active: an address failure says nothing about the credential, and the
       * next setup tries again. Resolves false, writing nothing, when the same
       * diagnostic is already saved or the connection changed since.
       */
      reportMcpDestinationRefusal?: (
        reason: keyof typeof MCP_DESTINATION_CONNECTION_ERRORS,
      ) => Promise<boolean>;
      /**
       * Clear a saved destination diagnostic once setup reached the address.
       * Present only while one is saved, so a healthy connection writes nothing.
       */
      clearMcpDestinationRefusal?: () => Promise<boolean>;
      /**
       * Record that the connector's server answered MCP setup with this HTTP
       * error status, on the exact native credential version that was used.
       * A diagnostic only: the connection stays active and keeps its version.
       * Resolves false, writing nothing, when the same diagnostic is already
       * saved or the connection changed since.
       */
      reportMcpSetupFailure?: (status: number) => Promise<boolean>;
      /**
       * Clear a saved setup diagnostic once setup listed the server's tools.
       * Present only while one is saved, so a healthy connection writes nothing.
       */
      clearMcpSetupFailure?: () => Promise<boolean>;
      /**
       * Record that the connector's server refused this exact credential while
       * MCP setup used it. The first refusal is only saved as a setup
       * diagnostic. A second one at least ten minutes later, with no working
       * setup in between, moves the connection to `needs_reauth`: nothing sends
       * the credential again until it is reconnected, and the owner is told
       * once, as after a refused refresh. True only for that move. Present for
       * a key the connection holds itself and a person added; never for one an
       * embedding product set up.
       */
      reportMcpCredentialRefused?: (status: number) => Promise<boolean>;
      /** Actual provider grants; never inferred from requested connection scopes. */
      grantedScopes?: string[];
      /** Metadata-only owner attribution from the immediate pre-use fence. */
      connectionUseAttribution?: ConnectionUseAttribution;
      /** Metadata-only equality key from current live authority; never credentials or authorization. */
      operationAuthorityDigest?: string;
      /**
       * Revalidate the exact accepted attempt immediately before one target
       * provider request. Credential lookup/refresh is a separate audited
       * boundary and must not manufacture a provider-request fact by itself.
       */
      authorizeProviderRequest?: () => Promise<boolean>;
      expiresAt?: Date | null;
      /**
       * Present for a Nango-backed connection: `headers` authenticate to the
       * Nango API, and the caller must send its already-validated provider
       * request through this proxy (see credentialRequestTarget).
       */
      proxy?: NangoProxyTransport;
    }
  | {
      status: "auth_needed";
      reason: McpCredentialAuthNeededReason;
      providerDomain: string;
      /** Credential authority is owned by the embedding host, not the native connection store. */
      authoritySource?: "host";
      provider?: string;
      connectionId?: string;
      scopes?: string[];
      resource?: string;
      selectedResources?: McpConnectionResourceScope[];
      authorizationUrl?: string;
    };

export type AuthNeededReason = Extract<
  ResolveConnectionCredentialResult,
  { status: "auth_needed" }
>["reason"];

export type ResolveConnectionCredentialInput = {
  workspaceId: string;
  subjectId?: string;
  serverId: string;
  toolName?: string;
  /** @deprecated Use toolName. Retained for the API's pre-existing broker call shape. */
  toolId?: string;
  connectionRef: McpServerConnectionRef;
  /** Exact MCP destination whose request would receive the resolved headers. */
  destinationUrl: string;
  /** Defaults to header-only MCP transport. */
  credentialTarget?: "mcp" | "http_api";
  forceRefresh?: boolean;
  /** Internal lookup mode. Preflight must not refresh credentials or record provider usage. */
  credentialResolutionMode?: "execution" | "preflight";
  /**
   * Approval preflight only: an expired OAuth access token that still has a
   * refresh token passes, because execution (never the preflight) refreshes
   * it. Ignored in execution mode.
   */
  preflightAcceptsRefreshableExpiry?: boolean;
  /** Frozen provider authority generation captured by the calling integration/catalog. */
  expectedAuthorityGeneration?: number;
  /** Attribution already authorized for forwarding to a host resolver; never authorizes local use. */
  hostConnectionUseAttribution?: ConnectionUseAttribution;
  /** Exact accepted attempt plus one stable physical-provider request id. */
  connectionUseContext?: AcceptedConnectionUseContext;
  /**
   * Transports the caller can apply besides sending `headers` to
   * `destinationUrl` directly. A Nango-backed connection resolves only for a
   * caller that declares `nango_proxy`; any other caller gets auth_needed.
   */
  acceptedTransports?: readonly "nango_proxy"[];
};

export const OFFICIAL_GMAIL_MCP_RESOURCE = "https://gmailmcp.googleapis.com/mcp/v1";

export const OFFICIAL_GMAIL_REST_HOST = "gmail.googleapis.com";

export type ConnectionBrokerDeps = {
  loadCredential: (
    db: Database,
    settings: Settings,
    input: ConnectionCredentialLookupInput,
  ) => Promise<ConnectionCredentialForBroker | null>;
  recordRefresh: (db: Database, input: ConnectionTokenRefreshInput) => Promise<boolean>;
  setStatus: (
    db: Database,
    workspaceId: string,
    status: ConnectionStatus,
    lastError: string | null,
    guard: ConnectionStatusGuard,
  ) => Promise<boolean>;
  recordUsed: (
    db: Database,
    workspaceId: string,
    connectionId: string,
    subjectId?: string | null,
  ) => Promise<void>;
  /**
   * Save or clear a diagnostic on the exact active connection version, without
   * changing its version. Absent: MCP setup diagnostics aren't recorded.
   */
  recordDiagnostic?: (
    db: Database,
    workspaceId: string,
    lastError: string | null,
    guard: ConnectionStatusGuard,
    replacing?: string | null,
  ) => Promise<boolean>;
  /**
   * Save that the server refused the credential of the exact active connection
   * version, and stop it when that confirms an earlier refusal; true when it
   * did. Absent: a refused credential stays in use.
   */
  recordCredentialRefusal?: (
    db: Database,
    workspaceId: string,
    refusal: { status: number; reauthError: string; at: Date },
    guard: ConnectionStatusGuard,
  ) => Promise<boolean>;
  refresh: typeof refreshOAuthConnectionCredential;
  /** Test/adapter seam; standalone defaults to the database-backed refresh lease. */
  withRefreshLease?: typeof withConnectionRefreshLease;
  /**
   * Deployment-wide lookup of the other active connections that may share a
   * grant the provider just refused (migration 1611), each then confirmed with
   * its own refresh. Null while it is not granted; absent means siblings are
   * never checked.
   */
  findGrantReauthSiblings?: (
    db: Database,
    input: OAuthGrantLookup,
  ) => Promise<OAuthGrantSibling[] | null>;
  encrypt: typeof encryptEnvironmentValue;
  keyBytes: typeof environmentsEncryptionKeyBytes;
  now: () => Date;
  authorizeAcceptedUse?: (
    db: Database,
    input: AcceptedConnectionUseContext & {
      serverId: string;
      connectionId?: string;
      providerDomain: string;
      connectionKind?: ConnectionKind;
      subjectScope?: "workspace" | "subject";
      ownerSubjectId?: string;
    },
  ) => Promise<AcceptedConnectionUseResolution>;
};

export type PermanentConnectionRefreshFailure = {
  workspaceId: string;
  connectionId: string;
  connectionVersion: number;
  subjectId: string | null;
  providerDomain: string;
  httpStatus: number;
  oauthErrorCode: string | null;
};

export type ConnectionTokenResolverOptions = {
  /** Provider-aware transport override used by local/integration adapters. */
  refreshTransport?: RefreshTransportOptions;
  /**
   * Optional provider adapter for an atomic, metadata-aware permanent refresh
   * transition. Returning true means the adapter owned the transition (even if
   * its CAS lost to newer truth); false falls back to generic needs_reauth.
   */
  transitionPermanentRefreshFailure?: (
    failure: PermanentConnectionRefreshFailure,
  ) => Promise<boolean>;
  /**
   * Called when a refresh was attempted and failed for a reason that may pass
   * (the token endpoint was unreachable, answered 5xx, 408 or 429, or the
   * refresh raced another change). The connection stays active and the result
   * is still `refresh_failed`. Not called for a rejected grant or for a
   * connection that cannot be refreshed at all (see
   * ConnectionNotRefreshableError): only reconnecting fixes those.
   */
  onTransientRefreshFailure?: (failure: { connectionId: string }) => void;
  /**
   * Called once, when this resolve is the one that moved an active connection
   * to `needs_reauth` because its provider rejected the stored grant or key. A later
   * resolve of the already-broken connection, a transient failure or a lost
   * status race never calls it, so the owner can be told exactly once.
   */
  onConnectionNeedsReauth?: (broken: ConnectionNeedsReauth) => void | Promise<void>;
  /**
   * Receives the started check of the other connections that may share a
   * grant the provider just refused (it never rejects). Defaults to leaving
   * it running detached; tests await it.
   */
  scheduleGrantSiblingCheck?: (check: Promise<void>) => void;
  /**
   * Swaps the vault values into a shared service connection's stored headers
   * (its credential holds `{{secret:…}}` references, see docs/secrets.md)
   * for one request. Runs with the connection's own vault reach, records the
   * use, and throws when a reference can't be resolved. Without it such a
   * connection never resolves: the result is auth_needed, and no reference
   * text is ever sent to the tool.
   */
  resolveCredentialReferences?: (
    input: CredentialReferenceResolution,
  ) => Promise<Record<string, string>>;
};

/** One request's shared-key resolution (see `resolveCredentialReferences`). */
export type CredentialReferenceResolution = {
  connection: {
    id: string;
    accountId: string;
    workspaceId: string;
    providerDomain: string;
  };
  /** The stored headers, references and all. */
  headers: Record<string, string>;
  serverId: string;
  toolName?: string;
  destinationUrl: string;
  /** Who and what caused this request, for the vault audit entry only. */
  onBehalfOf?: { subjectId?: string; sessionId?: string; turnId?: string };
};

/** A connection this resolve just found broken: only reconnecting fixes it. */
export type ConnectionNeedsReauth = {
  /** The workspace that holds the connection (a personal account may live elsewhere). */
  workspaceId: string;
  connectionId: string;
  subjectId: string | null;
  providerDomain: string;
  httpStatus: number;
  /** The accepted chat turn whose use found it, when there was one. */
  use?: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    attemptId: string;
    executionGeneration: number;
  };
};

export const inflight = new Map<string, Promise<ConnectionCredentialForBroker>>();
