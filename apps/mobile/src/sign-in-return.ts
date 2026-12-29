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
  "inbox-more",
  "meeting",
  "meetings",
  "runs",
  "session",
  "session-cards",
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
  "inbox-more",
  "meeting",
  "meetings",
  "runs",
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

/**
 * Whether the path is the sign-in browser's return address, which only
 * passes through to Home: a place waits until it has.
 */
export function whileSigningIn(pathname: string): boolean {
  return firstSegment(pathname) === "auth";
}

export type AccountStatus = "loading" | "signedOut" | "ready";

/** The account in use, as a noted place sees it. */
export interface ActiveAccount {
  id: string;
  subjectId: string | null;
  /**
   * When the last check the server accepted for its sign-in began (ms since
   * epoch); null until one has.
   */
  checkedAt: number | null;
}

/** A place asked for, and whether it was turned away for want of a sign-in. */
export interface Requested {
  path: string;
  turnedAway: boolean;
  /**
   * The account it belongs to: the one it was shown or turned away in, which
   * must be the one that signs in for it to open; null when there was no
   * account at all.
   */
  accountId?: string | null;
  /** The person a notification is for: only their account opens it. */
  subjectId?: string | null;
  /**
   * Noted by a notification tap: a newer tap replaces it. A system link
   * stays until a newer place is noted.
   */
  fromTap?: boolean;
  /** When it was asked for (ms since epoch); it is dropped {@link REQUEST_WAITS_MS} later. */
  at: number;
}

export interface Settled {
  requested: Requested | null;
  /** The place to open now. */
  open: string | null;
  /** Check the sign-in in use again: it was last checked before the place was asked for. */
  recheck: boolean;
}

/**
 * Settle a requested place against the account status. While loading, nothing
 * is decided yet; signed out, it waits for its account to sign in. Signed in,
 * a place for another account (the person a notification is for, else the
 * account it belongs to) keeps waiting. Only a check of the sign-in begun
 * after the place was asked for vouches for it: a place that waited then
 * opens; one the router showed is done. Until then a shown place stays with
 * this account, so a sign-in found expired opens it again after signing back
 * in. One that waited too long is dropped.
 */
export function settleRequested(
  requested: Requested | null,
  status: AccountStatus,
  active: ActiveAccount | null,
  now: number,
): Settled {
  const keep = (next: Requested | null): Settled => ({
    requested: next,
    open: null,
    recheck: false,
  });
  if (requested && now - requested.at > REQUEST_WAITS_MS) return keep(null);
  if (!requested || status === "loading") return keep(requested);
  if (status === "signedOut") {
    if (requested.turnedAway) return keep(requested);
    const accountId = requested.accountId ?? active?.id ?? null;
    return keep({ ...requested, turnedAway: true, accountId });
  }
  const forAnother = requested.subjectId
    ? requested.subjectId !== active?.subjectId
    : requested.accountId != null && requested.accountId !== active?.id;
  if (forAnother || !active) return keep(requested);
  const vouched = active.checkedAt !== null && active.checkedAt >= requested.at;
  if (requested.turnedAway) {
    return vouched ? { requested: null, open: requested.path, recheck: false } : keep(requested);
  }
  if (vouched) return keep(null);
  return {
    requested: { ...requested, accountId: active.id },
    open: null,
    recheck: active.checkedAt !== null,
  };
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
 * one's (kept at module level: the routing remounts on an account change). A
 * place an older tap left waiting for a sign-in gives way to it too; a system
 * link's does not, since a tap that settles quietly goes nowhere.
 */
export function beginTap(): () => boolean {
  const tap = ++latestTap;
  if (requested?.fromTap) requested = null;
  return () => tap === latestTap;
}

/**
 * After a notification's action button: when the action couldn't settle it
 * (it answered false or failed), open its chat instead, unless a newer tap
 * came since. Resolves whether the action settled it.
 */
export function afterTapAction(
  action: Promise<boolean>,
  isLatest: () => boolean,
  open: () => void,
): Promise<boolean> {
  return action.then(
    (settled) => {
      if (!settled && isLatest()) open();
      return settled;
    },
    () => {
      if (isLatest()) open();
      return false;
    },
  );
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
 * that lands signed out waits for its sign-in; one that waited too long, or
 * that a newer tap superseded, is dropped.
 */
export function settleSwitchedTap(
  targetAccountId: string,
  activeId: string | null,
  status: AccountStatus,
  at: number,
  now: number,
  isLatest: () => boolean,
): "wait" | "open" | "signIn" | "drop" {
  if (now - at > REQUEST_WAITS_MS || !isLatest()) return "drop";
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
  options: { subjectId?: string | null; turnedAway?: boolean; fromTap?: boolean } = {},
): void {
  const path = appPathOfLink(url);
  if (!path || !reopensAfterSignIn(path)) return;
  requested = {
    path,
    turnedAway: options.turnedAway ?? false,
    subjectId: options.subjectId ?? null,
    fromTap: options.fromTap ?? false,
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

let openSheets = 0;

/**
 * The sign-in sheet is up until the returned function is called. A noted place
 * waits for it to close: closing it dismisses everything above Home, so a
 * place opened under it would close too. (Tied to the sheet itself, not the
 * path: on Android the sign-in's return address puts Home above the sheet.)
 */
export function holdForSignInSheet(): () => void {
  openSheets += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openSheets -= 1;
    for (const listener of listeners) listener();
  };
}

/**
 * Apply {@link settleRequested} to the noted place: the path to open now, and
 * the place (by when it was asked for) whose account to check again, if any.
 */
export function settleNotedRequest(
  status: AccountStatus,
  active: ActiveAccount | null,
): { open: string | null; recheck: number | null } {
  // Signed out, settling only records that a place was turned away (it opens
  // nothing), so a link that arrives while the sheet is up still opens later.
  if (openSheets > 0 && status !== "signedOut") return { open: null, recheck: null };
  const at = requested?.at ?? null;
  const next = settleRequested(requested, status, active, Date.now());
  requested = next.requested;
  return { open: next.open, recheck: next.recheck ? at : null };
}
