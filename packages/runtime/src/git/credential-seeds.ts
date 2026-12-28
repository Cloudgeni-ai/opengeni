import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { GitCredentialProvider, GitCredentialTransport } from "@opengeni/contracts";

export type GitTokenSeeds = Partial<Record<GitCredentialProvider, string>>;

export type GitCredentialBindingSeed = {
  credentialBindingId: string;
  provider: GitCredentialProvider;
  token: string;
  transport?: GitCredentialTransport;
  expiresAt?: string;
  /** Total active bindings for this provider, used to suppress unsafe aliases. */
  providerBindingCount?: number;
  /**
   * Commit identity for this binding's repositories. The repository clone hook
   * writes it into each repository's local Git config (marked
   * `opengeni.managedIdentity`), so one session can mix repositories that
   * commit as different identities. `committer` is set only when it differs
   * from the author (a deployment with separate OPENGENI_GIT_COMMITTER_*).
   * Never a secret.
   */
  identity?: GitRepositoryIdentity;
  /**
   * Why this brokered binding has no credential in this turn. `token` is then
   * empty: Git and gh for its repositories stop with this text, and the
   * repositories are not cloned. Never a secret.
   */
  unavailable?: string;
  /**
   * Repositories of this brokered binding that `token` doesn't cover in this
   * turn: Git and gh for them stop with `message`, and they are not cloned.
   * Never a secret.
   */
  closed?: { repositoryUris: string[]; message: string };
};

/** A repository's commit identity: author, plus a committer when it differs. */
export type GitRepositoryIdentity = {
  name: string;
  email: string;
  committer?: { name: string; email: string } | undefined;
};

export type GitCredentialTokenWriterSession = SandboxSessionLike;

export type CodemodeTokenWriterSession = SandboxSessionLike;

export type StagedGitCredentialBindingSeed = {
  bindingHash: string;
  path: string;
};
