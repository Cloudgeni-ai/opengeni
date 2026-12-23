import type { AccessGrant, BrowserSession, Session } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { listFinishedMachineBrowserSessions } from "@opengeni/db";
import type { BrowserPlacements } from "./placements";
import { connectController, interactionFailure } from "./requests";

const CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
const CLEANUP_TIMEOUT_MS = 5 * 60_000;
/** The most ids one controller request accepts. */
const REMOVALS_PER_REQUEST = 16;
const MAX_REMEMBERED_MACHINES = 1_000;

/**
 * Frees the disk that finished browsers left on a person's machine: a
 * browser's files go when it ends, but one that ended while its machine was
 * out of reach kept them forever. Opening a browser there proves the machine
 * is reachable, so that starts one pass, at most every few hours per machine.
 * The controller lists the browsers it has files for and holds none of, and
 * only those whose record says they can never be used again are removed.
 */
export function createStoredBrowserCleanup(deps: ApiRouteDeps, placements: BrowserPlacements) {
  const nextPassAt = new Map<string, number>();

  async function removeFinishedBrowsers(
    grant: AccessGrant,
    sourceSession: Session,
    session: BrowserSession,
    connectedSandboxId: string,
  ): Promise<number> {
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    return await placements.withBrowserPlacement(
      sourceSession,
      grant,
      session.placement,
      null,
      session.controller?.placementInstanceId ?? null,
      "browser.control",
      signal,
      async (placement) => {
        const client = connectController(deps, grant, { session }, placement);
        const stored = await client.storedBrowserSessions();
        if (!stored) return 0;
        const finished = await listFinishedMachineBrowserSessions(deps.db, {
          accountId: grant.accountId,
          workspaceId: session.workspaceId,
          connectedSandboxId,
          browserSessionIds: stored,
        });
        let removed = 0;
        for (let from = 0; from < finished.length; from += REMOVALS_PER_REQUEST) {
          signal.throwIfAborted();
          const batch = finished.slice(from, from + REMOVALS_PER_REQUEST);
          removed += (await client.removeStoredBrowserSessions(batch)).length;
        }
        return removed;
      },
    );
  }

  /** Start a pass in the background after `session` opened, when one is due. */
  return async function cleanUpAfterOpening(
    grant: AccessGrant,
    sourceSession: Session,
    session: BrowserSession,
  ): Promise<void> {
    if (session.placement.kind !== "connected_machine") return;
    const key = `${session.workspaceId}:${session.placement.sandboxId}`;
    const now = Date.now();
    if ((nextPassAt.get(key) ?? 0) > now) return;
    if (nextPassAt.size >= MAX_REMEMBERED_MACHINES) nextPassAt.clear();
    nextPassAt.set(key, now + CLEANUP_INTERVAL_MS);
    try {
      const removed = await removeFinishedBrowsers(
        grant,
        sourceSession,
        session,
        session.placement.sandboxId,
      );
      if (removed > 0) {
        console.info("browser.stored_sessions_removed", {
          workspaceId: session.workspaceId,
          connectedSandboxId: session.placement.sandboxId,
          removed,
        });
      }
    } catch (error) {
      // Nothing was finished, so the next browser opened there tries again.
      nextPassAt.delete(key);
      console.warn("browser.stored_sessions_cleanup_failed", {
        workspaceId: session.workspaceId,
        connectedSandboxId: session.placement.sandboxId,
        failure: interactionFailure(error),
      });
    }
  };
}
