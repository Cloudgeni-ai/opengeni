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

/**
 * The status a noted place is settled against. A saved sign-in counts as
 * signed in only once the server has accepted it: until then it may have
 * expired, and the place must wait for the sign-in that follows.
 */
export function settlingStatus(status: AccountStatus, accessChecked: boolean): AccountStatus {
  return status === "ready" && !accessChecked ? "loading" : status;
}

/** The account in use, as a noted place sees it. */
export interface ActiveAccount {
  id: string;
  subjectId: string | null;
}

/** A place asked for, and whether it was turned away for want of a sign-in. */
export interface Requested {
  path: string;
  turnedAway: boolean;
  /**
   * The signed-out account it was turned away in, which must be the one that
   * signs in for it to open; null when there was no account at all.
   */
  accountId?: string | null;
  /** The person a notification is for: only their account opens it. */
  subjectId?: string | null;
  /** When it was asked for (ms since epoch); it is dropped {@link REQUEST_WAITS_MS} later. */
  at: number;
}

/**
 * Settle a requested place against the account status. Signed out, it waits
 * for that account to sign in. Signed in without waiting, the router already
 * showed it, and it is dropped. One that waited opens when its account signs
 * in (the person a notification is for, else the account it was turned away
 * in, else any account when there was none); in another account it keeps
 * waiting. While loading, nothing is decided yet. One that waited too long is
 * dropped.
 */
export function settleRequested(
  requested: Requested | null,
  status: AccountStatus,
  active: ActiveAccount | null,
  now: number,
): { requested: Requested | null; open: string | null } {
  if (requested && now - requested.at > REQUEST_WAITS_MS) return { requested: null, open: null };
  if (!requested || status === "loading") return { requested, open: null };
  if (status === "signedOut") {
    if (requested.turnedAway) return { requested, open: null };
    return {
      requested: { ...requested, turnedAway: true, accountId: active?.id ?? null },
      open: null,
    };
  }
  if (!requested.turnedAway) return { requested: null, open: null };
  const forAnother = requested.subjectId
    ? requested.subjectId !== active?.subjectId
    : requested.accountId != null && requested.accountId !== active?.id;
  if (forAnother) return { requested, open: null };
  return { requested: null, open: requested.path };
}

/**
 * Where a tapped notification opens: in the account in use, or in the account
 * of the person it names, switching to it, or first showing its sign-in when
 * it is signed out. One that names nobody stored here opens in the account in
 * use, as before; the server refuses what that account may not see.
 */
export function notificationAccount(
  subjectId: string | null | undefined,
  accounts: readonly { id: string; subjectId: string; signedOut?: boolean }[],
  activeId: string | null,
): { kind: "here" } | { kind: "switch"; id: string } | { kind: "signIn"; id: string } {
  const recipient = subjectId ? accounts.find((each) => each.subjectId === subjectId) : undefined;
  if (!recipient || recipient.id === activeId) return { kind: "here" };
  return recipient.signedOut
    ? { kind: "signIn", id: recipient.id }
    : { kind: "switch", id: recipient.id };
}

let requested: Requested | null = null;

let latestTap = 0;

/**
 * Mark a new notification tap. The returned check says whether it is still
 * the latest one, so a slower older tap can't put its sign-in over a newer
 * one's (kept at module level: the routing remounts on an account change).
 */
export function beginTap(): () => boolean {
  const tap = ++latestTap;
  return () => tap === latestTap;
}

/**
 * Whether the tap that launched the app can be read: once the saved accounts
 * have loaded, signed out too, so a signed-out launch still shows the sign-in
 * of the account the notification is for.
 */
export function readsLaunchTap(status: AccountStatus): boolean {
  return status !== "loading";
}

/**
 * A tapped notification waiting for its account to switch in. It opens once
 * that account is in, as a tap for the account in use does (noted, so a saved
 * sign-in that turns out expired opens it again after signing back in). One
 * that lands signed out waits for its sign-in; one that waited too long is
 * dropped.
 */
export function settleSwitchedTap(
  targetAccountId: string,
  activeId: string | null,
  status: AccountStatus,
  at: number,
  now: number,
): "wait" | "open" | "signIn" | "drop" {
  if (now - at > REQUEST_WAITS_MS) return "drop";
  if (activeId !== targetAccountId) return "wait";
  if (status === "signedOut") return "signIn";
  return status === "ready" ? "open" : "wait";
}
const listeners = new Set<() => void>();

/**
 * Note a place a link or notification is opening, if it is one that opens
 * again after signing in. A notification names the person it is for; one that
 * is already waiting for their sign-in is noted as turned away. Never throws:
 * every system link passes through here.
 */
export function noteRequestedLink(
  url: string,
  options: { subjectId?: string | null; turnedAway?: boolean } = {},
): void {
  const path = appPathOfLink(url);
  if (!path || !reopensAfterSignIn(path)) return;
  requested = {
    path,
    turnedAway: options.turnedAway ?? false,
    subjectId: options.subjectId ?? null,
    at: Date.now(),
  };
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
export function settleNotedRequest(
  status: AccountStatus,
  active: ActiveAccount | null,
): string | null {
  const next = settleRequested(requested, status, active, Date.now());
  requested = next.requested;
  return next.open;
}
