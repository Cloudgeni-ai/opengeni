import type { ConnectionMetadata } from "./connections";

export type PersonalGitHubConnectionMetadata = {
  credentialRole: "opengeni_github_personal";
  providerFamily: "github";
  providerPrincipalId: string;
  githubUserId: string;
  githubLogin: string;
  oauthEnvironment: string;
  oauthClientMarker: string;
  credentialBindingId: string;
  connectedAt: string;
  lastVerifiedAt: string;
  refreshTokenExpiresAt?: string | null | undefined;
  disconnectedAt?: string | null | undefined;
  [key: string]: unknown;
};

export type PersonalGitHubOAuthStartRequest = {
  connectionId?: string | undefined;
  returnPath?: string | undefined;
};

export type PersonalGitHubOAuthStartResponse = {
  authorizationUrl: string;
  expiresAt: string;
};

export type PersonalGitHubConnectionStatusResponse = {
  enabled: boolean;
  connection: ConnectionMetadata | null;
  reviewUrl: string | null;
  /** "All my repositories" can be turned on. Absent from older servers. */
  allRepositoriesAvailable?: boolean | undefined;
};

export type PersonalGitHubDisconnectRequest = {
  expectedVersion: number;
  idempotencyKey: string;
};

export type PersonalGitHubRepositoryAccess = "read" | "write";

export type PersonalGitHubRepositoryPermissions = {
  pull: boolean;
  push: boolean;
  admin: boolean;
  maintain: boolean;
  triage: boolean;
};

export type PersonalGitHubRepository = {
  repositoryId: string;
  fullName: string;
  canonicalUrl: string;
  defaultBranch: string;
  visibility: "public" | "private" | "internal";
  private: boolean;
  archived: boolean;
  disabled: boolean;
  permissions: PersonalGitHubRepositoryPermissions;
};

export type PersonalGitHubSelectedRepository = PersonalGitHubRepository & {
  selectedAccess: PersonalGitHubRepositoryAccess;
  selectionGeneration: number;
  selectedAt: string;
  lastVerifiedAt: string;
};

export type PersonalGitHubRepositorySelectionState = {
  connectionAuthorityGeneration: number;
  credentialBindingId: string;
  providerPrincipalId: string;
  selectionGeneration: number;
  /**
   * "All my repositories": every repository the person can access on GitHub,
   * up to this access. Null (or absent from older servers) means only
   * `repositories`, which are kept while the mode is on.
   */
  allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null | undefined;
  repositories: PersonalGitHubSelectedRepository[];
};

export type PersonalGitHubRepositoryCatalogItem = PersonalGitHubRepository & {
  /** The saved per-repository choice. */
  selectedAccess: PersonalGitHubRepositoryAccess | null;
  /**
   * The access Opengeni may use now: the saved choice, or in "All my
   * repositories" that mode's access lowered to GitHub's permission. Null
   * when not usable; absent from older servers, where `selectedAccess` is it.
   */
  effectiveAccess?: PersonalGitHubRepositoryAccess | null | undefined;
};

export type ListPersonalGitHubRepositoriesOptions = {
  cursor?: number | undefined;
  limit?: number | undefined;
  /** Find repositories by `owner/name` across everything the person can access (not paged). */
  query?: string | undefined;
};

export type ListPersonalGitHubRepositoriesResponse = {
  repositories: PersonalGitHubRepositoryCatalogItem[];
  nextCursor: number | null;
  selection: PersonalGitHubRepositorySelectionState;
};

export type PersonalGitHubRepositorySelectionInput = {
  repositoryId: string;
  fullName: string;
  access: PersonalGitHubRepositoryAccess;
};

export type ReplacePersonalGitHubRepositorySelectionsRequest = {
  expectedConnectionAuthorityGeneration: number;
  expectedSelectionGeneration: number;
  idempotencyKey: string;
  repositories: PersonalGitHubRepositorySelectionInput[];
  /** Turn "All my repositories" on with this access, or off with null. Omitted keeps it. */
  allRepositoriesAccess?: PersonalGitHubRepositoryAccess | null | undefined;
};

export type VerifyPersonalGitHubRepositorySelectionsRequest = {
  expectedConnectionAuthorityGeneration: number;
  expectedSelectionGeneration: number;
  idempotencyKey: string;
};

// --- GitHub ---------------------------------------------------------------------

export type GitHubRepository = {
  id: number;
  installationId: number;
  fullName: string;
  name: string;
  private: boolean;
  htmlUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  accountLogin: string;
  accountType: string | null;
  /** GitHub's archived flag, when the provider reported it. */
  archived?: boolean | undefined;
  /** GitHub's reported size in kilobytes, when reported. Zero means empty. */
  sizeKb?: number | undefined;
};

export type GitHubRepositoryScope = "all" | "selected";

export type GitHubBindingStatus = "disabled" | "unbound" | "bound";

export type GitHubAppSetupMode = "platform" | "operator";

export type GitHubInstallationLifecycle = "active" | "suspended" | "deleted" | "unverified";

/**
 * Why an installation is not active, in terms of the fix. Null while active;
 * servers before this field omit it.
 */
export type GitHubInstallationIssue =
  | "uninstalled"
  | "suspended"
  | "no_repositories"
  | "owner_unconfirmed"
  | "github_unreachable"
  | "account_changed";

export type GitHubInstallationBinding = {
  installationId: number;
  githubAccountId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  lifecycle: GitHubInstallationLifecycle;
  issue?: GitHubInstallationIssue | null | undefined;
  repositoryScope: GitHubRepositoryScope;
  repositoryCount: number;
  /** Opengeni-owned entry point for changing the installation's repository allowlist. */
  configureUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export type GitHubAppInfo = {
  configured: boolean;
  /** Truthful workspace binding state; server App credentials alone are not a binding. */
  status: GitHubBindingStatus;
  /** Platform deployments expose installation only; operator deployments may create an App. */
  setupMode: GitHubAppSetupMode;
  appId: string | null;
  clientId: string | null;
  appSlug: string | null;
  /**
   * What to write in a pull request or issue comment to mention the GitHub
   * App ("@opengeni-ai"). Null without a configured App. Older servers omit it.
   */
  mentionHandle?: string | null | undefined;
  /** Fresh OAuth-first existing-installation discovery and install entry point. */
  installUrl: string | null;
  /** Compatibility alias for installUrl. */
  linkUrl: string | null;
  /** Installation bindings owned independently by this workspace. */
  installations: GitHubInstallationBinding[];
  /** Setting names still missing when `configured` is false. */
  missing: string[];
};

export type GitHubRepositoriesResponse = {
  repositories: GitHubRepository[];
};

export type GitHubActionPolicyDecision = "allow" | "ask" | "block";

export type GitHubActionPolicyEffectiveDecision = GitHubActionPolicyDecision | "mixed";

export type GitHubActionPolicyGroup = "routine" | "review" | "merge";

/**
 * The groups of a personal actor. `sensitive` (Settings and deletions) covers
 * repository settings, secrets, environments, deletions, tag and
 * default-branch rewrites and unrecognised requests made with `gh` or Git. It
 * defaults to Ask.
 */
export type PersonalGitHubActionPolicyGroup = GitHubActionPolicyGroup | "sensitive";

export type GitHubActionPolicyActor =
  | { kind: "workspace_app"; installationId: number }
  | { kind: "personal"; connectionId: string };

export type GitHubActionPolicyActorState = GitHubActionPolicyActor & {
  label: string;
  /** `sensitive` is present for personal actors only. */
  groups: Record<GitHubActionPolicyGroup, GitHubActionPolicyEffectiveDecision> & {
    sensitive?: GitHubActionPolicyEffectiveDecision;
  };
};

export type GitHubActionPoliciesResponse = {
  enabled: boolean;
  actors: GitHubActionPolicyActorState[];
};

export type UpdateGitHubActionPolicyRequest = {
  actor: GitHubActionPolicyActor;
  /** `sensitive` applies only to personal actors. */
  group: PersonalGitHubActionPolicyGroup;
  decision: GitHubActionPolicyDecision;
};

export type VerifyPublicGitHubRepositoryRefRequest = {
  url: string;
  ref: string;
};

export type VerifyPublicGitHubRepositoryRefResponse = {
  owner: string;
  name: string;
  fullName: string;
  canonicalUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  ref: string;
  commitSha: string;
};

export type GitHubRepositoryBranch = {
  name: string;
  isDefault: boolean;
};

export type ListGitHubRepositoryBranchesOptions = {
  cursor?: number | undefined;
  limit?: number | undefined;
};

export type GitHubRepositoryBranchesResponse = {
  branches: GitHubRepositoryBranch[];
  nextCursor: number | null;
};

export type CreateGitHubAppManifestRequest = {
  appName?: string | undefined;
  organization?: string | undefined;
  public?: boolean | undefined;
  includeCiPermissions?: boolean | undefined;
};

export type CreateGitHubAppManifestResponse = {
  /** GitHub URL to POST the manifest to (personal or organization flow). */
  actionUrl: string;
  state: string;
  manifest: Record<string, unknown>;
};
