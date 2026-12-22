import { z } from "zod";
import * as primitives from "../primitives";
import type { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { defineSchema } from "../define-schema";

export const GitCredentialProvider = /* @__PURE__ */ defineSchema(() =>
  z.enum(["github", "gitlab", "azure_devops"]),
);

export type GitCredentialProvider = z.infer<typeof GitCredentialProvider>;

// Host-opaque identity for one independently mintable Git credential. It is
// deliberately NOT constrained to a filesystem-safe alphabet: runtimes hash it
// before using it in paths, command text, or environment variable names.
export const GitCredentialBindingId = /* @__PURE__ */ defineSchema(() =>
  z.string().min(1).max(256),
);

export type GitCredentialBindingId = z.infer<typeof GitCredentialBindingId>;

export const GitRepositoryAccess = /* @__PURE__ */ defineSchema(() => z.enum(["read", "write"]));

export type GitRepositoryAccess = z.infer<typeof GitRepositoryAccess>;

export const GitProviderRepositoryId = /* @__PURE__ */ defineSchema(() =>
  z.union([primitives.positiveInteger, primitives.nonEmptyString]),
);

export const GitCredentialRepositoryRef = /* @__PURE__ */ defineSchema(() =>
  z.object({
    provider: GitCredentialProvider.optional(),
    credentialBindingId: GitCredentialBindingId.optional(),
    access: GitRepositoryAccess.optional(),
    uri: primitives.nonEmptyString,
    ref: primitives.nonEmptyString,
    /** Immutable commit the caller expects `ref` to materialize. */
    expectedCommitSha: primitives.string.regex(/^[0-9a-f]{40}$/).optional(),
    repositoryId: GitProviderRepositoryId.optional(),
    installationId: GitProviderRepositoryId.optional(),
    projectId: GitProviderRepositoryId.optional(),
    connectionId: z.string().min(1).optional(),
  }),
);

export type GitCredentialRepositoryRef = z.infer<typeof GitCredentialRepositoryRef>;

// ============ connection-credential provider — Connection-credential provider (§7.6) ============
//
// The host-providable credential seam over Opengeni's run-scoped credential
// sites in the worker and API:
//   - GIT credentials: run-scoped provider tokens minted in
//     `sandboxEnvironmentForRun` (standalone self-mints GitHub App tokens from
//     `settings`; embedded hosts can broker GitHub, GitLab, and Azure DevOps)
//     and seeded off-manifest into sandbox token files for git + provider CLIs.
//   - SANDBOX secrets: run credentials resolved per turn (`runCredentials`)
//     and vault items supplied through the `vaultProvider` leg.
//   - MCP credentials: request-time transport headers for connection-backed
//     servers, shared by normal model tools and Codemode/Code Mode.
//
// In embedded/separate topologies the HOST owns these external connections
// (its GitHub App, its secret vault + encryption key). When a host binds this
// port, Opengeni asks the host to mint/decrypt per-run instead of self-minting
// from `settings`. Unset (standalone default) → byte-for-byte today's
// self-mint.
//
// Workspace-scope cross-check (the host-mapping safety guardrail): a credential
// provider returns the `workspaceId` it scoped the credential to, and the
// activity ASSERTS it agrees with the run's workspace BEFORE injecting
// any git provider token seed (or applying decrypted environment values). A host mapping bug that
// returns tenant B's creds while the run is tenant A is thereby caught at the
// seam, never silently injected into tenant A's sandbox.

export type GitCredentialsRequest = {
  accountId: string;
  workspaceId: string;
  /** Immutable authority admitted with the turn requesting this credential. */
  sessionId: string;
  rootSessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  initiator: TurnInitiator;
  initiatorContext: TurnInitiatorContext;
  // Provider defaults to "github" for the legacy request shape. GitHub-only
  // hosts can keep reading installationId/repositoryIds exactly as before;
  // provider-aware hosts should branch on this and repositoryRefs.
  provider?: GitCredentialProvider;
  // Present when the host supplied an explicit binding or when more than one
  // independently mintable credential exists for this provider. A host must
  // mint only this binding; Opengeni never treats provider identity as enough
  // to select among multiple accounts/installations.
  credentialBindingId?: GitCredentialBindingId;
  // Canonical lower-case host shared by this binding's repository refs when
  // there is exactly one. Binding-aware providers echo it when present.
  providerHost?: string;
  // Token requests are the existing behavior. Identity requests let lazy
  // sandbox provisioning resolve stable git author/committer identity before
  // the box exists while deferring the rotating token value to first provision.
  purpose?: "token" | "identity";
  // Provider-neutral repository refs for hosts that broker non-GitHub tokens.
  // For GitHub requests these are additive to the legacy fields below.
  repositoryRefs?: GitCredentialRepositoryRef[];
  // Legacy GitHub App installation shape retained for 0.x compatibility.
  installationId: number;
  repositoryIds: number[];
};

/**
 * One exact repository route exposed by a host-owned HTTPS smart-Git broker.
 *
 * `repositoryUri` must echo one URI from the request's `repositoryRefs`.
 * `brokerUri` is a stable, credential-free HTTPS remote. The rotating bearer
 * remains separate in `GitCredentials.token`, so it cannot leak through Git
 * configuration, provider-CLI arguments, manifests, or repository metadata.
 */
export type GitHttpBrokerRepositoryRoute = {
  repositoryUri: string;
  brokerUri: string;
};

/**
 * Optional transport override for credentials that cannot be safely narrowed
 * into a provider token. Omission retains the provider-token behavior.
 */
export type GitCredentialTransport = {
  kind: "http_broker";
  repositories: GitHttpBrokerRepositoryRoute[];
};

export type GitCredentials = {
  // The minted secret. For the default transport this is a provider token; for
  // `http_broker` it is the broker bearer. Required for purpose="token";
  // optional for purpose="identity" so hosts can return only stable git identity
  // before lazy sandbox provision. The value never enters the manifest.
  token?: string;
  // A host-owned exact smart-Git transport for providers whose available token
  // cannot be constrained to the selected repositories. Opengeni rewrites only
  // the echoed repository remotes and never exposes this bearer to provider
  // CLIs. Omitted means the token is a direct provider credential.
  transport?: GitCredentialTransport;
  // workspace-scope cross-check echo: the workspace the provider scoped this token to. The activity
  // asserts `workspaceId === request.workspaceId` before injecting.
  workspaceId: string;
  // Strict request echoes for binding-aware requests. Opengeni validates these
  // before accepting a token, preventing a host routing bug from returning a
  // sibling connection's credential. They remain optional for legacy single-
  // binding/provider hosts.
  credentialBindingId?: GitCredentialBindingId;
  provider?: GitCredentialProvider;
  providerHost?: string;
  // Optional provider expiry for host-managed proactive renewal. ISO-8601;
  // null/omitted means the host does not expose a deadline and Opengeni uses
  // its conservative bounded refresh cadence instead.
  expiresAt?: string | null;
  // Optional git identity override. When omitted the activity falls back to
  // today's `githubAppBotIdentity(settings)`.
  identity?: { name: string; email: string } | null;
};
