/*
 * Where a link or a notification was taking the person when no account was
 * signed in. The screens that need an account are guarded (app/_layout.tsx),
 * so the router shows sign-in instead; once an account signs in, the app
 * opens the place they asked for.
 */

/**
 * The app's routes that need a signed-in account, by first path segment.
 * Every other route (Home with its sign-in, the sign-in sheet and callback,
 * the link handoff, feedback and the lab) opens signed out.
 */
export const SIGNED_IN_ROUTES: readonly string[] = [
  "ai-providers",
  "artifact",
  "artifacts",
  "automation",
  "automation-new",
  "automations",
  "call",
  "delete-account",
  "inbox",
  "meeting",
  "meetings",
  "session",
  "sessions",
  "settings",
  "voice-command",
  "wake-phrase",
  "workspaces",
];

const signedInRoutes = new Set(SIGNED_IN_ROUTES);

/**
 * The app path a link names: `opengeni://session/x?at=5` and `/session/x?at=5`
 * both give `/session/x?at=5`. Web links give null; the app has no routes for them.
 */
export function appPathOfLink(url: string): string | null {
  if (/^https?:/iu.test(url)) return null;
  const path = url.replace(/^[a-z][a-z0-9+.-]*:/iu, "").replace(/^\/+/u, "/");
  return path.startsWith("/") ? path : `/${path}`;
}

/** Whether the app path opens a screen that needs a signed-in account. */
export function needsSignIn(path: string): boolean {
  const first = path.replace(/^\/+/u, "").split(/[/?#]/u)[0] ?? "";
  return signedInRoutes.has(decodeURIComponent(first));
}

export type AccountStatus = "loading" | "signedOut" | "ready";

/** A place asked for, and whether it was turned away for want of a sign-in. */
export interface Requested {
  path: string;
  turnedAway: boolean;
}

/**
 * Settle a requested place against the account status. Signed out, it waits
 * for a sign-in. Signed in, it opens if it had to wait; otherwise the router
 * already showed it and it is dropped. While loading, nothing is decided yet.
 */
export function settleRequested(
  requested: Requested | null,
  status: AccountStatus,
): { requested: Requested | null; open: string | null } {
  if (!requested || status === "loading") return { requested, open: null };
  if (status === "signedOut") {
    return { requested: { ...requested, turnedAway: true }, open: null };
  }
  return { requested: null, open: requested.turnedAway ? requested.path : null };
}

let requested: Requested | null = null;
const listeners = new Set<() => void>();

/** Note a place a link or notification is opening, if it needs an account. */
export function noteRequestedLink(url: string): void {
  const path = appPathOfLink(url);
  if (!path || !needsSignIn(path)) return;
  requested = { path, turnedAway: false };
  for (const listener of listeners) listener();
}

export function subscribeRequested(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function currentRequested(): Requested | null {
  return requested;
}

/** Apply {@link settleRequested} to the noted place; returns the path to open now. */
export function settleNotedRequest(status: AccountStatus): string | null {
  const next = settleRequested(requested, status);
  requested = next.requested;
  return next.open;
}
