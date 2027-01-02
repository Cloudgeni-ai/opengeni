/** What a tab does when it learns which build the server runs. */
export type DeploymentUpdate = "none" | "reload" | "prompt";

/**
 * A stale tab reloads by itself when nothing is at stake. While the person has
 * an unsent message or an unfinished upload it stays as it is, but says so:
 * otherwise it could run an old build for days without anyone knowing.
 */
export function decideDeploymentUpdate(
  revisions: { bundle: string; server: string },
  state: {
    /** This tab already reloaded for this server build and still runs the old one. */
    alreadyReloaded: boolean;
    reloadBlocked: boolean;
    /** The block is the person's own unfinished work, not a passing request. */
    unfinishedWork: boolean;
  },
): DeploymentUpdate {
  if (!revisions.bundle || !revisions.server || revisions.bundle === revisions.server)
    return "none";
  // Another reload would bring back the same old build.
  if (state.alreadyReloaded) return "none";
  if (state.unfinishedWork) return "prompt";
  return state.reloadBlocked ? "none" : "reload";
}
