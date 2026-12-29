import type { GitHubRepository } from "./github";

// ============ connection-credential provider — GitHub App API port (BYO-App, §7.6 / GitHub credential prototype remainder) ===
//
// The host-driven GitHub-API credential leg. GitHub credential prototype closed the establishment +
// gate (storage) axis; this closes the credential leg by making the live
// GitHub-API calls host-PROVIDABLE so a BYO-GitHub-App host drives its OWN App
// credentials (its own JWT-signing key, its own OAuth client) instead of
// Opengeni self-minting from `settings`:
//   - authorizeUser: OAuth code exchange + user-visible installation and
//     repository permission discovery. Retained for provider ABI compatibility;
//     visibility is not proof of installation authority and core does not use
//     this method for new workspace binding.
//   - verifyInstallationAccessForUser: OAuth code→token + installation lookup,
//     also retained for provider ABI compatibility and not used for binding.
//   - getInstallation: retained in the provider ABI for compatibility. Direct
//     existing-installation selection is fail-closed and core does not call
//     this method for binding.
//   - listRepositories: the installation-scoped repo listing behind
//     `GET /v1/workspaces/:id/github/repositories` (today
//     `listGitHubAppRepositories(settings, …)`).
//
// Unset (standalone default) → today's `settings`-based self-mint runs
// byte-for-byte (the live GitHub-API verify/list against Opengeni's own App).

export type GitHubInstallationSummary = {
  installationId: number;
  accountId: number;
  accountLogin: string | null;
  accountType: string | null;
  suspended: boolean;
};

export type GitHubInstallationAuthorityKind = "personal_owner" | "organization_owner";

export interface GitHubInstallationBindingCandidate {
  installation: GitHubInstallationSummary;
  authorityKind: GitHubInstallationAuthorityKind;
}

export interface GitHubInstallationBindingProof {
  actorId: number;
  actorLogin: string;
  authorityKind: GitHubInstallationAuthorityKind;
  installation: GitHubInstallationSummary;
  repositories: GitHubRepository[];
}

export type GitHubRepositoryPermissions = {
  admin: boolean;
  maintain: boolean;
  push: boolean;
  triage: boolean;
  pull: boolean;
};

export type GitHubUserRepositoryAccess = GitHubRepository & {
  permissions: GitHubRepositoryPermissions;
};

export type GitHubUserInstallationAccess = GitHubInstallationSummary & {
  repositories: GitHubUserRepositoryAccess[];
};

export type GitHubAppRepositoryBranchPage = {
  installationId: number;
  repositoryId: number;
  defaultBranch: string;
  branches: string[];
  nextPage: number | null;
};

export type GitHubAppApiPort = {
  /**
   * Exchange one fresh GitHub user-authorization code and prove current
   * installation authority. Implementations must accept only exact personal
   * ownership or active organization ownership; installation visibility,
   * repository permission bits, and App Manager metadata are not authority.
   * Organization ownership must be revalidated after repository discovery,
   * immediately before returning the proof used by the durable bind.
   */
  authorizeInstallationBinding?: (input: {
    code: string;
    installationId: number;
  }) => Promise<GitHubInstallationBindingProof>;
  /**
   * Exchange one fresh GitHub user-authorization code and return only existing
   * App installations for which that exact human is the personal owner or an
   * active organization owner. Visibility and repository permissions alone
   * must never produce a candidate.
   */
  discoverInstallationBindingCandidates?: (input: {
    code: string;
  }) => Promise<GitHubInstallationBindingCandidate[]>;
  authorizeUser?: (input: { code: string }) => Promise<GitHubUserInstallationAccess[]>;
  verifyInstallationAccessForUser?: (input: {
    code: string;
    installationId: number;
  }) => Promise<GitHubInstallationSummary>;
  getInstallation?: (input: {
    installationId: number;
  }) => Promise<GitHubInstallationSummary | null>;
  /**
   * The repositories GitHub shows these installations. The result must depend
   * only on `installationIds` (one GitHub instance per port): the API caches
   * it briefly per installation set and shares it across workspaces, which
   * apply their own bindings and allowlists to it on every read.
   *
   * Workspace allowlists follow this list, so it must be the installations'
   * live, uncached list from GitHub, and a failure must throw rather than
   * return an empty list (which would read as "the installation shares
   * nothing").
   */
  listRepositories?: (input: { installationIds?: number[] }) => Promise<GitHubRepository[]>;
  /**
   * List one bounded page of branch suggestions for one exact repository.
   * Implementations must keep the provider credential server-side and scope
   * it to exactly `repositoryId`; the caller separately rechecks the durable
   * workspace binding immediately before and after this provider request.
   */
  listRepositoryBranches?: (input: {
    installationId: number;
    repositoryId: number;
    page: number;
    limit: number;
  }) => Promise<GitHubAppRepositoryBranchPage>;
  /**
   * The longest of `candidates` that is a branch of one exact repository, or
   * null when none is. Same credential rules as `listRepositoryBranches`.
   */
  findRepositoryBranch?: (input: {
    installationId: number;
    repositoryId: number;
    candidates: readonly string[];
    /** Aborted when the caller stops waiting (a message send's time limit). */
    signal?: AbortSignal | undefined;
  }) => Promise<string | null>;
  /**
   * Where the App sends its webhooks (null when it has no webhook URL) and the
   * webhook events it is subscribed to. Read when a workspace adds a GitHub
   * event source and when a trigger lists the event types it can use.
   */
  getWebhookSetup?: () => Promise<{ webhookUrl: string | null; events: string[] }>;
  /**
   * Point the App's webhook at Opengeni's GitHub receiver, signed with the
   * webhook secret the deployment verifies (`OPENGENI_GITHUB_WEBHOOK_SECRET`).
   * Only called when the App has no webhook URL yet.
   */
  setWebhookUrl?: (input: { url: string }) => Promise<void>;
};
