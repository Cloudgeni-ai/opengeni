/** How long showing one commit may take, from the first Git read to the last. */
const GIT_SHOW_TIME_LIMIT_MS = 60_000;

/** The time limit all Git reads of one request share. */
export type GitReadLimits = { startedAt: number; timeLimitMs: number };

export function startGitReadLimits(timeLimitMs = GIT_SHOW_TIME_LIMIT_MS): GitReadLimits {
  return { startedAt: performance.now(), timeLimitMs };
}

/** Git stops first, so there is time left to transfer what it printed, and
 * then to look up how the files without a patch changed. */
const SHARE_OF_TIME = { capture: 5 / 6, transfer: 11 / 12, status: 1 } as const;

/** Seconds left for this step. Not positive once its time is up. */
export function remainingSeconds(limits: GitReadLimits, step: keyof typeof SHARE_OF_TIME): number {
  const end = limits.startedAt + limits.timeLimitMs * SHARE_OF_TIME[step];
  return (end - performance.now()) / 1_000;
}
