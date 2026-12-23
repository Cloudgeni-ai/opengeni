import { z } from "zod";
import type { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { defineSchema } from "../define-schema";
import type { SandboxBackend, SandboxOs } from "../sandbox/backends";
import type { GitCredentials, GitCredentialsRequest } from "./git-credentials";
import type { McpServerConnectionRef } from "./mcp-accounts";

export type CredentialAuthNeededReason =
  | "missing_connection"
  | "expired"
  | "insufficient_scope"
  | "refresh_failed";

/**
 * Host-owned run credentials are materialized below one Opengeni-owned sandbox
 * directory. Paths are relative POSIX names; the runtime validates traversal,
 * collisions, bounds, and modes before any content reaches a sandbox.
 */
export type RunCredentialFile = {
  path: string;
  content: string;
  mode?: "0400" | "0600";
  /**
   * Renewed in place: its path stays the same across renewals, so a
   * long-running process that re-reads it gets the new content, and
   * `${OPENGENI_RUN_CREDENTIAL_FILES}` in its content names the directory of
   * the renewable files. Other files are pinned to their generation and
   * written byte for byte.
   */
  renewable?: boolean;
};

export type RunCredentialAuthNeeded = {
  reason: CredentialAuthNeededReason;
  providerDomain?: string;
  connectionId?: string;
  scopes?: string[];
  resource?: string;
  authorizationUrl?: string;
  /** Bounded non-secret guidance. Never place credential material here. */
  message?: string;
};

export type RunCredentialsRequest = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  parentSessionId: string | null;
  rootSessionId: string;
  /** All sessions sharing this sandbox group share one OS/filesystem trust boundary. */
  sandboxGroupId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  /** Immutable authority admitted with this turn. */
  initiator: TurnInitiator;
  initiatorContext: TurnInitiatorContext;
  effectiveSandboxBackend: SandboxBackend;
  sandboxOs: SandboxOs;
  purpose: "provision" | "renewal";
  forceRefresh: boolean;
};

export type RunCredentialsResolution =
  | {
      /**
       * The frozen target/attempt must not receive host material. Hosts use
       * this for unsupported OSes/backends and policy-based opt-out; the
       * decision must remain stable for the attempt.
       */
      status: "not_applicable";
      accountId: string;
      workspaceId: string;
      sessionId: string;
    }
  | {
      status: "ok";
      /** Scope echoes are mandatory and checked before materialization. */
      accountId: string;
      workspaceId: string;
      sessionId: string;
      /** Secret environment values. Always delivered off-manifest. */
      environment: Record<string, string>;
      files?: RunCredentialFile[];
      /** Environment name to one returned relative file path. */
      fileEnvironment?: Record<string, string>;
      /** Secret, turn-local request headers for session-attached remote MCP servers. */
      mcp?: import("../workspace-integrations").CredentialProviderMcpHeaders[];
      /** Earliest material expiry. Null/omitted uses a bounded refresh cadence. */
      expiresAt?: string | null;
      /** Partial degradation: usable material may coexist with reconnect notices. */
      authNeeded?: RunCredentialAuthNeeded[];
    }
  | {
      status: "auth_needed";
      accountId: string;
      workspaceId: string;
      sessionId: string;
      authNeeded: RunCredentialAuthNeeded[];
    };

export type McpCredentialsRequest = {
  accountId: string;
  workspaceId: string;
  /** Immediate session whose model or Codemode call needs the credential. */
  sessionId: string;
  /** Workspace-scoped lineage root for accepted execution authority. */
  rootSessionId: string;
  turnId: string;
  /** Null only while a durable turn exists without a currently executing attempt. */
  attemptId: string | null;
  executionGeneration: number;
  /** The immutable authority that admitted this turn. Never substitute the sandbox caller. */
  initiator: TurnInitiator;
  initiatorContext: TurnInitiatorContext;
  /** Immediate technical caller, retained only as non-authoritative audit context. */
  callerSubjectId?: string;
  surface: "model" | "codemode";
  /** Canonical MCP destination that will receive the resolved headers. */
  destinationUrl: string;
  /**
   * Credential transport requested by the caller. Omitted means the existing
   * header-only MCP transport. The `http_api` target permits query/cookie
   * API-key placements for local API integrations
   * without making those placements eligible for a remote MCP request.
   */
  credentialTarget?: "mcp" | "http_api";
  serverId: string;
  toolName?: string;
  connectionRef: McpServerConnectionRef;
  forceRefresh: boolean;
  /** Canonical credential-free authority frozen on the accepted turn. */
  connectionUseAuthority?: unknown;
  /** Stable idempotency key for this one physical provider request. */
  connectionUseRequestId?: string;
};

export type McpCredentialAuthNeededReason =
  | CredentialAuthNeededReason
  | "personal_authority_unavailable"
  | "unsupported_auth"
  | "resource_scope_unavailable"
  /** A shared key's vault item is missing or out of the connection's reach. */
  | "designated_credential_unavailable";

export type ConnectionCredentialPlacement = {
  carrier: "header" | "query" | "cookie";
  name: string;
  value: string;
  prefix?: string;
};

export type ConnectionCredentialsPort = {
  // Every leg is optional: a host may drive only the credential classes it
  // owns. An unset leg falls through to today's standalone implementation for
  // that leg only. Host-owned secret stores are supplied through the
  // `vaultProvider` leg (`VaultConnectionCredentialsPort` in `@opengeni/vaults`).
  gitCredentials?(input: GitCredentialsRequest): Promise<GitCredentials>;
  /**
   * Resolve host-owned, session-aware sandbox credentials. Opengeni transports
   * and renews the material; the host
   * remains the sole owner of connection selection and credential policy.
   */
  runCredentials?(input: RunCredentialsRequest): Promise<RunCredentialsResolution>;
};

// Declared ahead of the scheduled-task projections that name it; the
// `tool.auth_needed` payload below uses the same enum.
export const ToolAuthNeededReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "missing_connection",
    "expired",
    "insufficient_scope",
    "refresh_failed",
    "personal_authority_unavailable",
    "unsupported_auth",
    "resource_scope_unavailable",
    // The workspace's explicitly designated credential (for example Codex Apps)
    // cannot be used; distinct from a token refresh failure.
    "designated_credential_unavailable",
    // The connected account lacks access this tool needs and its access is
    // fixed (managed outside Opengeni), so it cannot be given more here. Sent
    // as `accountReason` beside the legacy-safe `unsupported_auth`.
    "account_scope_fixed",
  ]),
);

export type ToolAuthNeededReason = z.infer<typeof ToolAuthNeededReason>;

/**
 * The reason fields of a `tool.auth_needed` notice for a tool whose access the
 * connected account lacks. An account whose access can be extended gets the
 * step-up `insufficient_scope`; a fixed-access account gets the legacy-safe
 * `unsupported_auth` (older clients show the tools as unavailable, with no
 * action) and the exact `accountReason` for newer clients.
 */
export function toolScopeShortfallReason(
  fixedAccess: boolean,
):
  | { reason: "insufficient_scope" }
  | { reason: "unsupported_auth"; accountReason: "account_scope_fixed" } {
  return fixedAccess
    ? { reason: "unsupported_auth", accountReason: "account_scope_fixed" }
    : { reason: "insufficient_scope" };
}
