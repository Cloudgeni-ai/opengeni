import { safeInAppPath } from "@opengeni/react/app/lib/return-to";

/**
 * A described setup's way back from Connect. Its own URL carries the whole
 * description, which can be too long for a return link (`from` takes 512
 * characters); then the description waits in this tab under a short,
 * workspace-scoped key and the setup comes back as `?resume=<key>`, for an
 * hour at most, like the setup's draft.
 */
const PREFIX = "opengeni.agentSetupResume.v1:";
const MAX_AGE_MS = 60 * 60 * 1000;
export const AGENT_SETUP_RESUME_KEY = /^[A-Za-z0-9_-]{8,64}$/u;

/** Prefixed so the router never reads a digits-only key as a number. */
export function newAgentSetupResumeKey(): string {
  return `r_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function storageKey(workspaceId: string, key: string): string {
  return `${PREFIX}${workspaceId}:${key}`;
}

export function agentSetupResumeHref(workspaceId: string, key: string): string {
  return `/workspaces/${encodeURIComponent(workspaceId)}/agents/setup?resume=${encodeURIComponent(key)}`;
}

/** The setup's own URL when a return link can hold it, else its resume URL (`resume: true`). */
export function describedSetupReturnPath(
  setupHref: string,
  workspaceId: string,
  key: string,
): { path: string; resume: boolean } {
  return safeInAppPath(setupHref) !== undefined
    ? { path: setupHref, resume: false }
    : { path: agentSetupResumeHref(workspaceId, key), resume: true };
}

export function saveAgentSetupResume(
  workspaceId: string,
  key: string,
  describe: string,
  now = Date.now(),
): void {
  try {
    window.sessionStorage.setItem(
      storageKey(workspaceId, key),
      JSON.stringify({ savedAt: now, describe }),
    );
  } catch {
    // Storage full or off: the setup page starts over after signing in.
  }
}

/** The description kept for this key in this workspace, if still fresh. */
export function readAgentSetupResume(
  workspaceId: string,
  key: string,
  now = Date.now(),
): string | undefined {
  try {
    const raw = window.sessionStorage.getItem(storageKey(workspaceId, key));
    if (!raw) return undefined;
    const value = JSON.parse(raw) as { savedAt?: unknown; describe?: unknown };
    return typeof value.describe === "string" &&
      value.describe.trim() &&
      typeof value.savedAt === "number" &&
      now - value.savedAt <= MAX_AGE_MS
      ? value.describe.slice(0, 2000)
      : undefined;
  } catch {
    return undefined;
  }
}
