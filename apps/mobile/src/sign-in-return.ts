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
 * The screens a link may still open after signing in: ones that only show
 * something. A screen that acts as it opens (a call starts at once) or that
 * leads somewhere sensitive is not replayed; its link just lands on Home.
 */
export const REOPENED_ROUTES: readonly string[] = [
  "artifact",
  "artifacts",
  "automation",
  "automations",
  "inbox",
  "meeting",
  "meetings",
  "session",
  "sessions",
];

const reopenedRoutes = new Set(REOPENED_ROUTES);

/** How long a link waits for a sign-in: long enough to sign in through the web. */
export const REQUEST_WAITS_MS = 10 * 60_000;

/**
 * The app path a link names: `opengeni://session/x?at=5` and `/session/x?at=5`
 * both give `/session/x?at=5`. Web links give null; the app has no routes for them.
 */
export function appPathOfLink(url: string): string | null {
  if (/^https?:/iu.test(url)) return null;
  const path = url.replace(/^[a-z][a-z0-9+.-]*:/iu, "").replace(/^\/+/u, "/");
  return path.startsWith("/") ? path : `/${path}`;
}

function firstSegment(path: string): string | null {
  const first = path.replace(/^\/+/u, "").split(/[/?#]/u)[0] ?? "";
  try {
    return decodeURIComponent(first);
  } catch {
    return null;
  }
}

/** Whether the app path opens a screen that needs a signed-in account. */
export function needsSignIn(path: string): boolean {
  const first = firstSegment(path);
  return first !== null && signedInRoutes.has(first);
}

/** Whether a link to the app path, turned away to sign in, opens after signing in. */
export function reopensAfterSignIn(path: string): boolean {
  const first = firstSegment(path);
  return first !== null && reopenedRoutes.has(first);
}

export type AccountStatus = "loading" | "signedOut" | "ready";

/** A place asked for, and whether it was turned away for want of a sign-in. */
export interface Requested {
  path: string;
  turnedAway: boolean;
  /**
   * The signed-out account it was turned away in, which must be the one that
   * signs in for it to open; null when there was no account at all.
   */
  accountId?: string | null;
  /** When it was asked for (ms since epoch); it is dropped {@link REQUEST_WAITS_MS} later. */
  at: number;
}

/**
 * Settle a requested place against the account status. Signed out, it waits
 * for that account to sign in. Signed in, it opens if it had to wait and the
 * same account signed in (any account, when there was none); otherwise the
 * router already showed it, or it was for another account, and it is dropped.
 * While loading, nothing is decided yet. One that waited too long is dropped.
 */
export function settleRequested(
  requested: Requested | null,
  status: AccountStatus,
  accountId: string | null,
  now: number,
): { requested: Requested | null; open: string | null } {
  if (requested && now - requested.at > REQUEST_WAITS_MS) return { requested: null, open: null };
  if (!requested || status === "loading") return { requested, open: null };
  if (status === "signedOut") {
    if (requested.turnedAway) return { requested, open: null };
    return { requested: { ...requested, turnedAway: true, accountId }, open: null };
  }
  const sameAccount = requested.accountId == null || requested.accountId === accountId;
  return { requested: null, open: requested.turnedAway && sameAccount ? requested.path : null };
}

let requested: Requested | null = null;
const listeners = new Set<() => void>();

/**
 * Note a place a link or notification is opening, if it is one that opens
 * again after signing in. Never throws: every system link passes through here.
 */
export function noteRequestedLink(url: string): void {
  const path = appPathOfLink(url);
  if (!path || !reopensAfterSignIn(path)) return;
  requested = { path, turnedAway: false, at: Date.now() };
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
export function settleNotedRequest(status: AccountStatus, accountId: string | null): string | null {
  const next = settleRequested(requested, status, accountId, Date.now());
  requested = next.requested;
  return next.open;
}
