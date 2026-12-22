import { CAPABILITY_DESCRIPTORS } from "@opengeni/contracts";
import { codemodeWorkspaceUrl } from "../mcp/first-party-server";
import { collectGitIdentityEnvironment } from "../settings/environment-access";
import type { Settings } from "../settings/schema";
import { resolveFirstPartyDelegationSecret } from "../settings/signing-secrets";
import { collectSandboxEnvironment, sandboxEnvironmentVariableNames } from "./manifest-environment";

const DEFAULT_SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** Platform-owned manifest env names that are not `OPENGENI_*` pointers. */
const PLATFORM_SANDBOX_ENVIRONMENT_NAMES = new Set([
  "HOME",
  "PATH",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_ASKPASS",
  "GIT_TERMINAL_PROMPT",
]);

/**
 * The manifest-env constants predicate (W1 secrets delivery, RM-3). A sandbox
 * manifest may carry only deployment constants: HOME, PATH, git identity and
 * askpass pointers, `OPENGENI_*` pointers, and the deployment allowlist
 * (`sandboxEnvironmentVariableNames`). User secrets never qualify: they are
 * resolved per command from `{{secret:…}}` references. Used by `buildManifest`
 * and the persisted-envelope strip as a defensive filter.
 */
export function sandboxManifestEnvironmentNamePredicate(
  settings: Settings,
): (name: string) => boolean {
  const deployment = new Set(sandboxEnvironmentVariableNames(settings));
  return (name) =>
    PLATFORM_SANDBOX_ENVIRONMENT_NAMES.has(name) ||
    name.startsWith("OPENGENI_") ||
    deployment.has(name);
}

/**
 * Where a managed sandbox keeps the credential files the platform writes: Git
 * provider tokens, per-binding Git tokens and broker passes, and the Codemode
 * bearer. A managed sandbox's HOME is its workspace, which workspace archives
 * and snapshots save and later boxes restore, so these files live on the box's
 * own disk instead, in a directory private to the user that writes them (mode
 * 0700, created by the runtime's setup commands, refused when it is a link or
 * belongs to another user). A box that replaces this one starts without them,
 * and the next turn's setup writes them again. See docs/credentials.md
 * ("Platform credential files in sandboxes").
 */
export const SANDBOX_PLATFORM_CREDENTIALS_DIR = "/tmp/opengeni-credentials";

export const SANDBOX_GIT_CREDENTIALS_DIR = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-credentials`;

export const SANDBOX_GIT_TOKEN_FILE = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/git-token`;

export const SANDBOX_CODEMODE_TOKEN_FILE = `${SANDBOX_PLATFORM_CREDENTIALS_DIR}/codemode-token`;

function prependPathEntry(pathValue: string | undefined, entry: string): string {
  const parts = (pathValue ?? DEFAULT_SANDBOX_PATH).split(":").filter(Boolean);
  return [entry, ...parts.filter((part) => part !== entry)].join(":");
}

/**
 * The STABLE run-scoped sandbox environment: the subset of a run's box-manifest
 * environment that is IDENTICAL whether the box is first warmed by the worker
 * TURN or by an API-direct ATTACH (viewer / Channel-A / desktop / terminal). It
 * is the layered base every cold box must be created with so the box carries the
 * environment a later turn's manifest declares: a live box keeps the environment
 * it was created with (the SDK no longer refuses a run over a difference; it
 * keeps the box's), so a key missing here would be missing for the box's life.
 *
 * Precedence (lowest → highest): deployment allowlist (`collectSandboxEnvironment`)
 * < git identity (`collectGitIdentityEnvironment`) < the backend-aware HOME default.
 * The manifest holds deployment constants only: user secrets never ride it.
 * They are resolved per command from `{{secret:…}}` references (W1 delivery).
 *
 * DELIBERATELY EXCLUDES the per-run, ROTATING git provider token VALUES that
 * `sandboxEnvironmentForRun` mints when a repository resource is
 * attached: that token is minted FRESH per call, so it is not a stable, attach-
 * reproducible value and must not be part of the shared base. Under the token-
 * broker (B1) token VALUES never ride the manifest at all — they are seeded to
 * FILES inside the box and git/provider CLI auth reads those files. What IS stable
 * and lives here for provisioned boxes are the token directory / GitHub alias
 * FILE PATH and wrapper PATH entries: constants derived from HOME, so they
 * appear IDENTICALLY on BOTH the turn AND every attach manifest (the manifest
 * environment stays the same even as tokens rotate). These
 * helper pointers are deliberately not added for selfhosted/local/none because
 * the platform never mints or seeds git provider tokens there. The attach
 * surfaces have only the `Session` (no repo resources) and so never seed a token,
 * but unwritten files simply yield no auth; the BLOCKING attach-vs-turn error
 * this helper fixes is for the common (no-repo) provisioned-box case.
 */
export function stableSandboxEnvironmentForRun(
  settings: Settings,
  options: { workspaceId?: string } = {},
): Record<string, string> {
  const environment: Record<string, string> = {
    ...collectSandboxEnvironment(settings),
    ...collectGitIdentityEnvironment(settings),
  };
  // Backend-aware HOME: a provisioned box (docker + every cloud provider) runs the
  // agent under the descriptor's workspaceRoot. `local` runs in-process as the host
  // unix user (keep its real $HOME); `selfhosted` runs on a user's machine and must
  // likewise preserve that machine's real HOME; `none` has no box.
  const descriptor = CAPABILITY_DESCRIPTORS[settings.sandboxBackend];
  if (
    settings.sandboxBackend !== "none" &&
    settings.sandboxBackend !== "local" &&
    settings.sandboxBackend !== "selfhosted"
  ) {
    environment.HOME ??= descriptor.workspaceRoot;
  }
  // TOKEN-BROKER (B1): the STABLE credential FILE PATHS and CLI wrapper PATH for
  // provisioned boxes only. Constants derived from the resolved HOME (falling
  // back to the descriptor workspaceRoot), so they are parity-safe — they join
  // the shared base and therefore appear IDENTICALLY on BOTH the worker-turn
  // manifest AND every API-direct attach manifest. Only PATHS are stable; token
  // VALUES live exclusively in files that runtime seeds off-manifest.
  const provisionedGitHelperBackend =
    settings.sandboxBackend !== "none" &&
    settings.sandboxBackend !== "local" &&
    settings.sandboxBackend !== "selfhosted";
  if (provisionedGitHelperBackend) {
    const home = environment.HOME ?? descriptor.workspaceRoot;
    // Credential files live outside the workspace (SANDBOX_PLATFORM_CREDENTIALS_DIR);
    // the wrappers on PATH hold none and stay under HOME.
    environment.OPENGENI_GIT_CREDENTIALS_DIR ??= SANDBOX_GIT_CREDENTIALS_DIR;
    environment.OPENGENI_GIT_TOKEN_FILE ??= SANDBOX_GIT_TOKEN_FILE;
    environment.OPENGENI_GIT_CLI_WRAPPER_DIR ??= `${home}/.opengeni/bin`;
    environment.PATH = prependPathEntry(environment.PATH, environment.OPENGENI_GIT_CLI_WRAPPER_DIR);
  }
  if (settings.sandboxBackend !== "selfhosted" && resolveFirstPartyDelegationSecret(settings)) {
    environment.OPENGENI_CODEMODE_TOKEN_FILE ??= SANDBOX_CODEMODE_TOKEN_FILE;
    if (settings.ogtoolPackageSpec) {
      environment.OPENGENI_OGTOOL_PACKAGE_SPEC ??= settings.ogtoolPackageSpec;
    }
    if (options.workspaceId) {
      environment.OPENGENI_CODEMODE_URL ??= codemodeWorkspaceUrl(settings, options.workspaceId);
    }
  }
  return environment;
}

/**
 * Whether a resource set carries a GitHub-App-connected repository (installation
 * + repository ids present) — the SAME predicate the worker turn uses to decide
 * whether it declares the stable git-auth pointers. Attach surfaces call this so
 * an attach-warmed cold box carries the IDENTICAL manifest env a later repo turn
 * declares (env parity — see applyGitAuthPointerEnvironment).
 */
export function hasGitHubRepositorySelection(
  resources: ReadonlyArray<{
    kind: string;
    provider?: unknown;
    installationId?: unknown;
    repositoryId?: unknown;
    githubInstallationId?: unknown;
    githubRepositoryId?: unknown;
  }>,
): boolean {
  const positive = (value: unknown): boolean =>
    (typeof value === "number" && Number.isInteger(value) && value > 0) ||
    (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0);
  return resources.some(
    (resource) =>
      resource.kind === "repository" &&
      ((positive(resource.githubInstallationId) && positive(resource.githubRepositoryId)) ||
        (resource.provider === "github" &&
          positive(resource.installationId) &&
          positive(resource.repositoryId))),
  );
}

export function hasGitCredentialRepositorySelection(
  resources: ReadonlyArray<{
    kind: string;
    provider?: unknown;
    githubInstallationId?: unknown;
    githubRepositoryId?: unknown;
  }>,
): boolean {
  return resources.some(
    (resource) =>
      resource.kind === "repository" &&
      (resource.provider === "github" ||
        resource.provider === "gitlab" ||
        resource.provider === "azure_devops" ||
        hasGitHubRepositorySelection([resource])),
  );
}

/**
 * TOKEN-BROKER (B1) parity: the STABLE git-auth POINTER environment a
 * repo-attached run declares — GIT_ASKPASS (a fixed path under HOME; the script
 * itself is provisioned at box setup) and GIT_TERMINAL_PROMPT. NO rotating value
 * rides here (the token lives in the file behind the askpass), so the layer is
 * attach-reproducible and MUST be applied identically by the worker turn
 * (sandboxEnvironmentForRun) AND every API-direct attach surface that can
 * cold-create the box (viewer attach, channel-A ops). A box cold-created
 * WITHOUT this layer lacks keys the next repo turn's manifest declares, for the
 * box's whole life (observed live: an open session page's viewer attach won the
 * cold-create race against the first turn).
 *
 * Commit identity is deliberately NOT part of this layer. One session can mix
 * repositories that commit as different identities (the GitHub App bot and the
 * person's own GitHub account), and a live box keeps its creation-time manifest
 * env for its whole life, so a box-wide GIT_AUTHOR_* value would be both wrong
 * for mixed sessions and frozen to whichever surface cold-created the box. The
 * repository-clone hook writes each repository's identity into that
 * repository's local Git config instead. Only a deployment-configured identity
 * (`collectGitIdentityEnvironment`, part of the stable base) remains box-wide,
 * as the default for repositories without their own identity.
 *
 * Mutates and returns `environment`.
 */
export function applyGitAuthPointerEnvironment(
  environment: Record<string, string>,
  /** @deprecated Ignored: commit identity is per repository, written by the clone hook. */
  _identity?: { name: string; email: string } | null,
): Record<string, string> {
  environment.GIT_ASKPASS = `${environment.HOME ?? "/workspace"}/.opengeni/askpass`;
  environment.GIT_TERMINAL_PROMPT = "0";
  return environment;
}
