import type { Settings } from "@opengeni/config";
import type { ResourceRef } from "@opengeni/contracts";

/**
 * Whether the platform should seed a repository resource by `git clone` inside
 * the sandbox before the agent starts.
 *
 * SAFETY GATE (selfhosted/bring-your-own machine): the clone hook writes into
 * `posixPath.join("/workspace", mountPath)`, which a selfhosted agent rewrites
 * to a path under its REAL launch directory — so a platform-initiated clone
 * lands on the user's actual disk. A connected machine already owns its
 * filesystem; the platform must NEVER clone onto it. We therefore key the
 * decision off the EFFECTIVE/active backend, not just the session's HOME backend
 * (`settings.sandboxBackend`): a session can run on the cloud default while its
 * active sandbox has been swapped to a connected machine (active_sandbox_id → a
 * selfhosted lease), in which case the agent actually executes on the user's
 * machine even though the home backend is e.g. "modal". `activeSandboxBackend`
 * defaults to the home backend, so a session whose HOME backend is "selfhosted"
 * is gated with no caller change, and every cloud path is byte-for-byte
 * unchanged.
 */
export function repositoryUsesSandboxClone(
  settings: Settings,
  resource: Extract<ResourceRef, { kind: "repository" }>,
  activeSandboxBackend: Settings["sandboxBackend"] = settings.sandboxBackend,
): boolean {
  if (activeSandboxBackend === "selfhosted") {
    return false;
  }
  return (
    // Unbound repositories must wait until run credentials have been delivered.
    // Manifest Git entries materialize before that helper is available.
    !repositoryHasExplicitGitConnection(resource) ||
    // A best-effort repository must go through the clone hook: the SDK's
    // manifest materialization has no per-entry failure tolerance.
    resource.optional === true ||
    settings.sandboxBackend === "modal" ||
    Boolean(resource.expectedCommitSha) ||
    Boolean(resource.githubInstallationId && resource.githubRepositoryId) ||
    Boolean(resource.provider)
  );
}

/** An explicit platform selection never falls back to product Git credentials. */
export function repositoryHasExplicitGitConnection(
  resource: Extract<ResourceRef, { kind: "repository" }>,
): boolean {
  return (
    resource.connectionId !== undefined ||
    resource.credentialBindingId !== undefined ||
    resource.connectionType !== undefined ||
    resource.githubInstallationId !== undefined
  );
}
