/** How long starting a transfer job waits before the job carries on as a
 * retained background process. Longer than the launch's check of a lost
 * earlier job (one heartbeat), so the launch has printed whether it started
 * or joined a job by then; a small transfer may finish at once. Every caller
 * waits longer than this for a transfer anyway. */
export const WORKSPACE_TRANSFER_LAUNCH_YIELD_MS = 10_000;

/** How long one check of a running transfer waits in the box for its end. */
export const WORKSPACE_TRANSFER_POLL_SECONDS = 15;

/** What a transfer that moved nothing for `stallSeconds` (the configured
 * stall time) and was ended reports. */
export function workspaceTransferStalledMessage(stallSeconds: number): string {
  const minutes = stallSeconds / 60;
  const span = Number.isInteger(minutes)
    ? `${minutes} minute${minutes === 1 ? "" : "s"}`
    : `${stallSeconds} second${stallSeconds === 1 ? "" : "s"}`;
  return `The file transfer in the sandbox moved no data for ${span} and was ended; nothing was saved. Try again.`;
}

/** How long the sandbox tries to reach storage before a file transfer gives
 * up (curl's connect timeout). */
export const WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS = 30;

/** The failure of a transfer whose sandbox never reached storage. */
export function workspaceTransferUnreachableMessage(
  connectSeconds: number = WORKSPACE_TRANSFER_CONNECT_TIMEOUT_SECONDS,
): string {
  return `The sandbox could not reach storage within ${connectSeconds} second${connectSeconds === 1 ? "" : "s"}, so the file transfer was ended; nothing was saved. Try again.`;
}

export const WORKSPACE_TRANSFER_LOST_MESSAGE =
  "The file transfer in the sandbox stopped before it finished, because the sandbox restarted or the transfer's process ended; nothing was saved. Try again.";

/** Time a direct request keeps after a file transfer's own limit, for its
 * verification and cleanup. */
export const WORKSPACE_TRANSFER_DEADLINE_MARGIN_MS = 2 * 60_000;

/** How long a transfer may try to reach storage, and stop moving. */
export type WorkspaceTransferTiming = { stallSeconds: number; connectSeconds: number };
