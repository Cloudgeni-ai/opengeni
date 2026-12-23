import {
  applyGitAuthPointerEnvironment,
  codemodeWorkspaceUrl,
  stableSandboxEnvironmentForRun,
  type Settings,
} from "@opengeni/config";
import type { ResourceRef } from "@opengeni/contracts";
import {
  gitCredentialSelections,
  mintRunGitTokensWithIdentity,
  type GitCredentialBindingSeed,
  type GitTokenExpiries,
  type GitTokenSeeds,
  type RunGitCredentialOptions,
} from "@opengeni/core/git-credentials";
import { mintSandboxCodemodeToken, type SandboxCodemodeAuthority } from "@opengeni/runtime/sandbox";

// Run-scoped Git credential minting lives in @opengeni/core, shared with the
// API's run_on; these names keep their worker import path.
export {
  assertGitCredentialRenewalTransportUnchanged,
  gitCredentialAuthorityForTurn,
  gitHubTokenAuthorizationSelections,
  gitHubTokenMintSelection,
  gitHubTokenMintSelections,
  mintPersonalGitHubRunGitCredentials,
  mintRunGitCredentialBinding,
  mintRunGitCredentials,
  mintRunGitToken,
  mintRunGitTokens,
  personalGitHubRepositoryUris,
  repositoryCommitIdentity,
  type ConnectionScope,
  type GitCommitIdentity,
  type GitCredentialAuthority,
  type GitCredentialBindingSeed,
  type GitHubTokenMintAuthorization,
  type GitHubTokenMintSelection,
  type GitTokenExpiries,
  type GitTokenSeeds,
  type MintedRunGitCredentials,
  type RunGitCredentialOptions,
} from "@opengeni/core/git-credentials";

export {
  CODEMODE_TOKEN_TTL_SECONDS,
  mintSandboxCodemodeToken,
  type MintedSandboxCodemodeToken,
  type SandboxCodemodeAuthority,
} from "@opengeni/runtime/sandbox";

export async function sandboxEnvironmentForRun(
  settings: Settings,
  resources: ResourceRef[],
  // §7.6 connection-credential provider - optional host git-credential provider + the run scope it needs
  // (unset, the standalone default → self-mint from `settings` byte-for-byte).
  // `skipGitHubToken` (Stage D): a connected-machine turn skips the inert platform
  // token mint entirely and returns the stable base env unchanged. `deferGitHubToken`
  // is the lazy CLOUD path: apply stable git-auth pointers now, mint only the token
  // value later. `= {}` default so the non-optional reads below are safe.
  options: RunGitCredentialOptions & {
    skipGitHubToken?: boolean;
    /**
     * Codemode credential delivery for this attempt. Managed sandboxes receive
     * stable URL/file pointers in their manifest and the bearer through the
     * lifecycle file writer. Connected Machines receive no manifest pointers;
     * the worker injects the minted bearer only into exact exec requests.
     */
    codemodeDelivery?: "managed_file" | "transient_exec" | "none";
    deferGitHubToken?: boolean;
    codemodeAuthority?: SandboxCodemodeAuthority;
  } = {},
): Promise<{
  environment: Record<string, string>;
  gitToken?: string;
  gitTokens?: GitTokenSeeds;
  gitTokenExpiresAt?: GitTokenExpiries;
  gitCredentialBindings?: GitCredentialBindingSeed[];
  codemodeToken?: string;
  codemodeTokenExpiresAt?: Date;
}> {
  // Precedence: deployment allowlist < git identity < backend-aware HOME (the
  // STABLE base, shared with the API-direct attach paths via
  // stableSandboxEnvironmentForRun) < platform run-scoped git auth (applied
  // below, always last). No user values: secrets are delivered per command (W1).
  //
  // TOKEN-BROKER (B1): run-scoped git provider tokens are NO LONGER layered into
  // the box/agent MANIFEST env (no GH_TOKEN/GITHUB_TOKEN/GITLAB_TOKEN/
  // AZURE_DEVOPS_EXT_PAT/GIT_CONFIG_* extraheader). They are minted once per turn
  // and returned separately as provider token seeds; the caller threads them
  // OFF-MANIFEST as clone-seed exec env vars so the clone hook writes stable token
  // files. The manifest carries only stable pointers (GIT_ASKPASS,
  // GIT_TERMINAL_PROMPT, OPENGENI_GIT_CREDENTIALS_DIR, and
  // OPENGENI_GIT_TOKEN_FILE), so token VALUES never ride the manifest and the
  // manifest environment stays the same even though tokens rotate.
  // Per-repository commit identity rides each binding to the clone hook, which
  // writes it into the repository's local Git config.
  // GitHub keeps the legacy `gitToken`/OPENGENI_GIT_TOKEN_FILE alias. The worker
  // proactively renews every selected provider behind these stable pointers.
  const stableOptions = options.scope ? { workspaceId: options.scope.workspaceId } : {};
  const environment = stableSandboxEnvironmentForRun(settings, stableOptions);
  const codemodeDelivery = options.codemodeDelivery ?? "managed_file";
  // Connected Machines keep their machine-wide environment untouched. Their
  // URL, package hint, and direct bearer are projected only onto an exact child
  // exec request by SelfhostedSession, never into the manifest or filesystem.
  if (codemodeDelivery !== "managed_file") {
    delete environment.OPENGENI_CODEMODE_URL;
    delete environment.OPENGENI_CODEMODE_TOKEN_FILE;
    delete environment.OPENGENI_OGTOOL_PACKAGE_SPEC;
  }
  const codemodeScope = options.scope;
  const codemodeToken =
    codemodeDelivery !== "none" && codemodeScope && options.codemodeAuthority
      ? await mintSandboxCodemodeToken(settings, codemodeScope, options.codemodeAuthority)
      : undefined;
  if (codemodeDelivery === "managed_file" && codemodeToken && codemodeScope) {
    environment.OPENGENI_CODEMODE_URL ??= codemodeWorkspaceUrl(settings, codemodeScope.workspaceId);
  }
  const selections = gitCredentialSelections(resources);
  // NO-TOKEN SKIP (Stage D, change B): when the turn's EFFECTIVE compute backend is
  // a connected machine (selfhosted), platform git provider tokens are INERT: exec
  // routes over NATS to the user's machine, which uses ITS OWN git credentials, and
  // the box those tokens would auth is never created. So skip the token mint entirely
  // and return the STABLE base env (no gitToken/gitTokens). Env-
  // parity holds: the SAME base object still feeds buildManifest + the SelfhostedSession
  // manifest, so the agent's manifest describes the machine (the SDK no longer
  // refuses a run over an environment difference). The API-direct viewer attach path already drops the
  // token under this exact contract — proof a box runs fine without it.
  if (selections.length === 0 || options.skipGitHubToken) {
    return {
      environment,
      ...(codemodeToken
        ? {
            codemodeToken: codemodeToken.token,
            codemodeTokenExpiresAt: codemodeToken.expiresAt,
          }
        : {}),
    };
  }
  if (options.deferGitHubToken) {
    // Commit identity is per repository and travels with each minted binding
    // to the clone hook, so the lazy path needs no identity lookup up front.
    applyGitAuthPointerEnvironment(environment);
    return {
      environment,
      ...(codemodeToken
        ? {
            codemodeToken: codemodeToken.token,
            codemodeTokenExpiresAt: codemodeToken.expiresAt,
          }
        : {}),
    };
  }
  // Run-scoped sandbox preparation for repository resources. GitHub retains the
  // legacy request shape and standalone self-mint path. Non-GitHub providers are
  // host-brokered only: without a `gitCredentials` port there is no token value
  // to seed, and the runtime wrappers degrade to passthrough.
  const minted = await mintRunGitTokensWithIdentity(settings, selections, options);
  // TOKEN-BROKER (B2): the askpass helper is PROVISIONED AT SETUP (runtime) into a
  // per-box, user-writable path in the SAME dir as the token file, instead of a
  // baked image script at /usr/local/bin/opengeni-git-askpass. The clone-hook seed
  // block writes both the token file AND this askpass script before the fetch, so
  // git auth becomes correct on ANY box image (including pre-existing warm boxes on
  // their next turn's clone hook) — no product image needs to carry the askpass.
  // The pointer layer is the SHARED config helper so every API-direct attach
  // surface (viewer attach, channel-A) declares the IDENTICAL env when it
  // cold-creates the box for a repo-attached session — an attach-warmed box
  // missing these keys kills the next repo turn on the SDK's manifest-env guard.
  applyGitAuthPointerEnvironment(environment);
  return {
    environment,
    ...(minted.gitTokens.github ? { gitToken: minted.gitTokens.github } : {}),
    ...(Object.keys(minted.gitTokens).length > 0 ? { gitTokens: minted.gitTokens } : {}),
    ...(Object.keys(minted.expiresAt).length > 0 ? { gitTokenExpiresAt: minted.expiresAt } : {}),
    ...(minted.bindings.length > 0 ? { gitCredentialBindings: minted.bindings } : {}),
    ...(codemodeToken
      ? {
          codemodeToken: codemodeToken.token,
          codemodeTokenExpiresAt: codemodeToken.expiresAt,
        }
      : {}),
  };
}
